/**
 * fast-check properties for the dispatch modes and error policies: every
 * valid `mode` x `errors` pairing, plain-value and async-generator
 * callbacks, failures at generated points, and a generated completion
 * order (fc.scheduler), so a later position can fail before an earlier one.
 *
 * Same conventions as test/properties.spec.js (replay, run budget and
 * vacuity gates live in test/fc-harness.js): seeds stay random, sources are
 * timer-free, and anything a property finds is pinned as a plain example
 * spec. Every oracle here is mutation-checked; the mutants that must die by
 * it are named in the oracle's comment.
 */

import chai from 'chai';
import fc from 'fast-check';

import { bufferedAsyncMap } from '../index.js';
import {
  assertNotVacuous,
  fcAssert,
  numRuns,
  propertyBudget,
  pullOutcome,
} from './fc-harness.js';

/** @typedef {import('./fc-harness.js').PullOutcome} PullOutcome */
/** @typedef {{ delay: number, gen: boolean, yields: number, failAt: number | undefined }} ItemSpec */
/** @typedef {'unordered' | 'ordered' | 'eagerly-ordered'} Mode */
/** @typedef {'fail-eventually' | 'fail-fast' | 'fail-in-order'} ErrorsMode */

// Generated runs are short, but the scheduler walks every step: ~10ms/run
// measured under c8, ~3x headroom.
const { fcParams: baseParams, mochaTimeoutMs } = propertyBudget(30);
// The "later position failed first" branch fires in a few percent of runs,
// so the default sweep is at least 300 runs (~0.2s) for the vacuity gate to
// hold; an explicit FC_NUM_RUNS below 100 (a replay) is left as given.
const fcParams = {
  ...baseParams,
  numRuns: numRuns >= 100 ? Math.max(numRuns, 300) : numRuns,
};

/** @type {fc.Arbitrary<ItemSpec>} */
const itemArb = fc.oneof(
  // A plain-value callback; failAt 0 means it rejects instead of resolving.
  fc.record({
    delay: fc.integer({ max: 3, min: 0 }),
    failAt: fc.option(fc.constant(0), { freq: 2, nil: undefined }),
    gen: fc.constant(false),
    yields: fc.constant(1),
  }),
  // `delay` adds 0..3 scheduler steps before every outcome or step, so an
  // earlier position is often the slow one.
  // An async-generator callback yielding 0..4 values; failAt k throws
  // before yielding value k (k === yields throws after the last yield).
  fc.integer({ max: 5, min: 0 }).chain(yields => fc.record({
    delay: fc.integer({ max: 3, min: 0 }),
    failAt: fc.option(fc.integer({ max: yields, min: 0 }), { freq: 2, nil: undefined }),
    gen: fc.constant(true),
    yields: fc.constant(yields),
  }))
);

/**
 * @param {Mode} mode
 * @param {ErrorsMode} errors
 * @returns {fc.Arbitrary<[Mode, ErrorsMode]>}
 */
const pairing = (mode, errors) => fc.constant(/** @type {[Mode, ErrorsMode]} */ ([mode, errors]));

// fail-in-order carries the most branch-dependent oracle, so it is drawn
// three times as often: its "a later position failed first" branch must
// fire within the default 100 runs.
/** @type {fc.Arbitrary<number | undefined>} */
// eslint-disable-next-line unicorn/no-useless-undefined -- fc.constant needs the value it always produces
const noFailure = fc.constant(undefined);

/**
 * The layout where the fail-in-order boundary has to MOVE: a slow head
 * that succeeds, an earlier position that fails late, long generators in
 * between, and a later position that fails first. Random items almost
 * never line up like this, so a share of runs is built this way on purpose.
 *
 * @type {fc.Arbitrary<ItemSpec[]>}
 */
const movingBoundaryArb = fc.tuple(
  fc.record({ delay: fc.constant(3), failAt: noFailure, gen: fc.constant(false), yields: fc.constant(1) }),
  fc.record({ delay: fc.integer({ max: 3, min: 2 }), failAt: fc.integer({ max: 2, min: 1 }), gen: fc.constant(true), yields: fc.constant(2) }),
  fc.array(fc.record({ delay: fc.integer({ max: 1, min: 0 }), failAt: noFailure, gen: fc.constant(true), yields: fc.integer({ max: 5, min: 3 }) }), { maxLength: 2, minLength: 1 }),
  fc.record({ delay: fc.constant(0), failAt: fc.constant(0), gen: fc.constant(false), yields: fc.constant(1) })
).map(([head, early, middle, late]) => [head, early, ...middle, late]);

/** @type {fc.Arbitrary<[Mode, ErrorsMode]>} */
const modeErrorsArb = fc.oneof(
  { arbitrary: pairing('unordered', 'fail-eventually'), weight: 1 },
  { arbitrary: pairing('unordered', 'fail-fast'), weight: 1 },
  { arbitrary: pairing('ordered', 'fail-eventually'), weight: 1 },
  { arbitrary: pairing('ordered', 'fail-fast'), weight: 1 },
  { arbitrary: pairing('ordered', 'fail-in-order'), weight: 3 },
  { arbitrary: pairing('eagerly-ordered', 'fail-eventually'), weight: 1 },
  { arbitrary: pairing('eagerly-ordered', 'fail-fast'), weight: 1 },
  { arbitrary: pairing('eagerly-ordered', 'fail-in-order'), weight: 3 }
);

/**
 * The values position `pos` delivers before it fails or ends, in order.
 *
 * @param {ItemSpec} spec
 * @param {number} pos
 * @returns {string[]}
 */
const producedValues = (spec, pos) => {
  const count = spec.failAt ?? spec.yields;
  return Array.from({ length: count }, (_, i) => `p${pos}.${i}`);
};

/**
 * @param {readonly string[]} needle
 * @param {readonly string[]} haystack
 * @returns {boolean}
 */
const isPrefix = (needle, haystack) => needle.length <= haystack.length && needle.every((v, i) => v === haystack[i]);

describe('bufferedAsyncMap() mode x error-policy properties', function () {
  this.timeout(mochaTimeoutMs);

  it('delivers exactly what each mode and error policy promises, under a generated completion order', async () => {
    const stats = {
      cleanOrdered: 0,
      cleanUnordered: 0,
      failEventually: 0,
      failFast: 0,
      failFastOrderedPrefix: 0,
      failInOrder: 0,
      failInOrderLaterFailedFirst: 0,
      failInOrderMidGenerator: 0,
    };

    await fcAssert(fc.asyncProperty(
      fc.scheduler(),
      fc.oneof(
        {
          arbitrary: fc.record({
            // A third of the random runs drop every failure, so clean runs
            // stay common in every mode.
            bufferSize: fc.integer({ max: 4, min: 1 }),
            items: fc.tuple(fc.array(itemArb, { maxLength: 6, minLength: 1 }), fc.nat(2))
              .map(([items, clean]) => clean === 0 ? items.map(spec => ({ ...spec, failAt: undefined })) : items),
            lookahead: fc.integer({ max: 4, min: 1 }),
            modeErrors: modeErrorsArb,
            pauses: fc.array(fc.integer({ max: 2, min: 0 }), { maxLength: 8 }),
          }),
          weight: 4,
        },
        {
          // Every item admitted at once, in the one mode where the boundary
          // moves (mutant (b): a boundary frozen at the first failure seen).
          arbitrary: fc.record({
            bufferSize: fc.constant(6),
            items: movingBoundaryArb,
            lookahead: fc.constant(4),
            modeErrors: pairing('eagerly-ordered', 'fail-in-order'),
            pauses: fc.constant([]),
          }),
          weight: 2,
        },
        {
          // A fail-fast error that commits while the consumer is paused and
          // source pulls are still in flight (mutant (e): a pull settling
          // after the commit must not dispatch).
          arbitrary: fc.record({
            bufferSize: fc.integer({ max: 4, min: 2 }),
            items: fc.tuple(
              fc.record({ delay: fc.constant(0), failAt: fc.constant(0), gen: fc.constant(false), yields: fc.constant(1) }),
              fc.array(fc.record({ delay: fc.integer({ max: 3, min: 1 }), failAt: noFailure, gen: fc.constant(false), yields: fc.constant(1) }), { maxLength: 5, minLength: 3 })
            ).map(([first, rest]) => [first, ...rest]),
            lookahead: fc.constant(1),
            modeErrors: fc.oneof(pairing('unordered', 'fail-fast'), pairing('ordered', 'fail-fast'), pairing('eagerly-ordered', 'fail-fast')),
            pauses: fc.tuple(fc.integer({ max: 4, min: 2 })).map(([first]) => [first]),
          }),
          weight: 1,
        }
      ),
      // `pauses`: scheduler steps the consumer waits before each pull, so
      // errors also commit while nobody is pulling.
      async (s, { bufferSize, items, lookahead, modeErrors: [mode, errors], pauses }) => {
        /** @type {Map<number, Error>} */
        const errorsByPos = new Map();
        /** @type {Error[]} */
        const thrownOrder = [];
        let dispatchedAfterAbort = 0;
        let generatorsStarted = 0;
        let generatorsFinalized = 0;
        // fail-in-order: generator steps started for a position past the
        // earliest failure thrown so far (mutants (b) frozen boundary, (c)
        // a lane stepped past the boundary).
        let stepsPastBoundary = 0;
        const earliestFailed = () => Math.min(Number.POSITIVE_INFINITY, ...errorsByPos.keys());

        /**
         * @param {number} pos
         * @returns {Error}
         */
        const fail = (pos) => {
          const err = new Error(`fail at ${pos}`);
          errorsByPos.set(pos, err);
          thrownOrder.push(err);
          return err;
        };

        /**
         * @param {number} pos
         * @param {{ signal: AbortSignal }} opts
         * @returns {Promise<string> | AsyncGenerator<string>}
         */
        const callback = (pos, { signal }) => {
          if (signal.aborted) dispatchedAfterAbort++;
          const spec = /** @type {ItemSpec} */ (items[pos]);
          if (!spec.gen) {
            return (async () => {
              for (let wait = 0; wait <= spec.delay; wait++) {
                await s.schedule(Promise.resolve(), `value ${pos} wait ${wait}`);
              }
              if (spec.failAt !== undefined) throw fail(pos);
              return `p${pos}.0`;
            })();
          }
          return (async function * () {
            generatorsStarted++;
            try {
              for (let i = 0; i <= spec.yields; i++) {
                if (pos > earliestFailed()) stepsPastBoundary++;
                for (let wait = 0; wait <= spec.delay; wait++) {
                  await s.schedule(Promise.resolve(), `gen ${pos} step ${i} wait ${wait}`);
                }
                if (spec.failAt === i) throw fail(pos);
                if (i < spec.yields) yield `p${pos}.${i}`;
              }
            } finally {
              generatorsFinalized++;
            }
          })();
        };

        // The source answers each pull after a scheduled delay, so pulls are
        // routinely still in flight when an error commits (mutant (e): a
        // pull that settles after the commit must not dispatch).
        const source = (async function * () {
          for (let pos = 0; pos < items.length; pos++) {
            await s.schedule(Promise.resolve(), `source ${pos}`);
            yield pos;
          }
        })();

        const iterator = bufferedAsyncMap(
          source,
          callback,
          /** @type {import('../index.js').BufferedAsyncMapOptions} */ ({
            bufferSize,
            errors,
            mode,
            ...(mode === 'eagerly-ordered' ? { lookahead } : {}),
          })
        );

        /** @type {string[]} */
        const delivered = [];
        /** @type {PullOutcome[]} */
        const terminal = [];
        const consume = (async () => {
          for (let pull = 0; ; pull++) {
            for (let wait = 0; wait < (pauses[pull] ?? 0); wait++) {
              await s.schedule(Promise.resolve(), `consumer pause ${pull}.${wait}`);
            }
            const outcome = await pullOutcome(iterator);
            if (outcome.rejected || outcome.result.done) {
              terminal.push(outcome);
              break;
            }
            delivered.push(/** @type {string} */ (outcome.result.value));
          }
          // Done forever after the terminal outcome.
          terminal.push(await pullOutcome(iterator), await pullOutcome(iterator));
        })();
        await s.waitFor(consume);
        await s.waitAll();

        const [first, ...after] = terminal;
        const rejection = first?.rejected ? first.reason : undefined;
        for (const outcome of after) {
          chai.expect(outcome.rejected === false && outcome.result.done, 'done forever after the terminal outcome').to.equal(true);
        }
        chai.expect(new Set(delivered).size, 'no value delivered twice').to.equal(delivered.length);
        // Mutant (g): a generator not closed at cleanup.
        chai.expect(generatorsFinalized, 'every started generator finished or was closed').to.equal(generatorsStarted);

        const failingPositions = [...errorsByPos.keys()].toSorted((a, b) => a - b);
        const sourceOrder = items.flatMap((spec, pos) => producedValues(spec, pos));
        const anyFailure = items.some(spec => spec.failAt !== undefined);

        if (!anyFailure) {
          chai.expect(rejection, 'clean run does not reject').to.equal(undefined);
          if (mode === 'unordered') {
            stats.cleanUnordered++;
            chai.expect(delivered.toSorted(), 'clean unordered: same multiset as the sequential flatMap').to.deep.equal(sourceOrder.toSorted());
          } else {
            stats.cleanOrdered++;
            // Mutant (f): a value dropped in an ordered clean run.
            chai.expect(delivered, 'clean ordered: exactly the sequential flatMap').to.deep.equal(sourceOrder);
          }
          return;
        }

        if (errors === 'fail-in-order') {
          stats.failInOrder++;
          // The earliest failing source position, whenever it failed.
          const p = /** @type {number} */ (items.findIndex(spec => spec.failAt !== undefined));
          const pSpec = /** @type {ItemSpec} */ (items[p]);
          if (pSpec.gen && /** @type {number} */ (pSpec.failAt) > 0) stats.failInOrderMidGenerator++;
          if (thrownOrder[0] !== errorsByPos.get(p)) stats.failInOrderLaterFailedFirst++;
          const expected = [
            ...items.slice(0, p).flatMap((spec, pos) => producedValues(spec, pos)),
            ...producedValues(pSpec, p),
          ];
          // Everything before position p runs to completion and p itself
          // is stepped up to its failure, so p's failure is always reached
          // and the run must reject. Without these two checks the error
          // equality below passed vacuously (undefined === undefined) for a
          // run that ended done before p's failing step ran (model mutant:
          // a generator that returns instead of throwing at failAt).
          chai.expect(errorsByPos.has(p), 'fail-in-order: the earliest failing position actually threw').to.equal(true);
          chai.expect(first?.rejected, 'fail-in-order: a run whose failure was thrown rejects').to.equal(true);
          // Mutants (a) commit like fail-fast, (b) frozen boundary, (c) a
          // value past the boundary: each changes the delivered prefix or
          // the rejecting error.
          chai.expect(delivered, 'fail-in-order: exactly the successful prefix up to the failing step').to.deep.equal(expected);
          chai.expect(rejection, 'fail-in-order: rejects with the earliest failing position\'s error').to.equal(errorsByPos.get(p));
          chai.expect(stepsPastBoundary, 'fail-in-order: no generator step starts past the earliest observed failure').to.equal(0);
          return;
        }

        if (errors === 'fail-fast') {
          stats.failFast++;
          // The consumer pulls until a terminal outcome, so a run that never
          // commits consumes everything and reaches every generated failure:
          // at least one is thrown and the run rejects. Only the first one
          // thrown is asserted; later failures may never run after the
          // commit. Without these checks the equality below passed
          // vacuously for a run that ended done before any failure ran
          // (model mutant: a generator that returns instead of throwing).
          chai.expect(thrownOrder.length, 'fail-fast: a generated failure was actually thrown').to.be.at.least(1);
          chai.expect(first?.rejected, 'fail-fast: a run whose failure was thrown rejects').to.equal(true);
          // Mutant (d): rejecting with the source-order-earliest error
          // instead of the first one observed.
          chai.expect(rejection, 'fail-fast: rejects with the first error thrown').to.equal(thrownOrder[0]);
          // Mutant (e): a dispatch after the commit (the commit aborts the
          // shared signal, so a later dispatch sees it aborted).
          chai.expect(dispatchedAfterAbort, 'fail-fast: nothing dispatched after the commit').to.equal(0);
          const allowed = new Set(items.flatMap((spec, pos) => producedValues(spec, pos)));
          chai.expect(delivered.every(v => allowed.has(v)), 'fail-fast: only genuinely produced values').to.equal(true);
          if (mode !== 'unordered') {
            stats.failFastOrderedPrefix++;
            const p = items.findIndex(spec => spec.failAt !== undefined);
            const bound = [
              ...items.slice(0, p).flatMap((spec, pos) => producedValues(spec, pos)),
              ...producedValues(/** @type {ItemSpec} */ (items[p]), p),
            ];
            chai.expect(isPrefix(delivered, bound), 'fail-fast, ordered modes: delivered values are a source-order prefix').to.equal(true);
          }
          return;
        }

        stats.failEventually++;
        chai.expect(rejection, 'fail-eventually: rejects once something failed').to.not.equal(undefined);
        const captured = rejection instanceof AggregateError ? rejection.errors : [rejection];
        chai.expect(captured.length, 'fail-eventually: at least one captured error').to.be.at.least(1);
        for (const err of captured) {
          chai.expect(failingPositions.some(pos => errorsByPos.get(pos) === err), 'fail-eventually: only thrown errors, identity preserved').to.equal(true);
        }
        if (!(rejection instanceof AggregateError)) {
          chai.expect(captured.length, 'a single captured error is thrown as itself').to.equal(1);
        }
        const allowed = new Set(sourceOrder);
        chai.expect(delivered.every(v => allowed.has(v)), 'fail-eventually: only genuinely produced values').to.equal(true);
      }
    ), fcParams);

    assertNotVacuous(stats);
  });
});
