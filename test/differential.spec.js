// Differential order check: drives a reference build and the working tree
// through the same seeded schedule and compares their traces event for event.
//
// Skipped unless BAI_REFERENCE names a reference build's index.js (a detached
// worktree of a known-good commit, outside this repository), so the default
// `npm test` is unaffected. Run it with `npm run diff:ref`:
//
//   BAI_REFERENCE=/path/to/ref/index.js DIFF_CASES=20000 npm run diff:ref
//
// BAI_CANDIDATE overrides the build under test (default: this worktree's
// index.js; append `?copy` to load a second instance of the same file).
// DIFF_SEED offsets the case seeds; DIFF_STOP_AT_FIRST=1 stops at the first
// diverging case (for the harness's own sensitivity checks).
//
// The trace records every foreign call the library makes (source and
// sub-iterator next/return (including their order), callback invocations and
// per-callback signal aborts), every settle the scheduler performs, and each pull's outcome, in
// the order they happen. Nothing is timer-driven and nothing between picks
// drains to a macrotask, so a change that moves a delivery by one microtask
// turn, picks a different sub-iterator, or reorders same-tick results shows up
// as a diverging trace.

import { pathToFileURL } from 'node:url';

import chai from 'chai';

import { createScheduler } from './helpers/scheduler.js';

chai.should();

/** @typedef {typeof import('../index.js')} Library */
/** @typedef {import('./helpers/scheduler.js').Scheduler} Scheduler */
/** @typedef {'unordered' | 'ordered' | 'eagerly-ordered'} Mode */
/** @typedef {'fail-fast' | 'fail-eventually' | 'fail-in-order'} ErrorsOption */
/** @typedef {'plain' | 'reject' | 'throw' | 'gen' | 'genSlow' | 'shared' | 'self'} ItemKind */

/**
 * @typedef Scenario
 * @property {Mode} mode
 * @property {ErrorsOption} errors
 * @property {number} bufferSize
 * @property {number} count source items
 * @property {ItemKind[]} kinds per item
 * @property {number[]} fan values per generator item
 * @property {Map<number, 'reject' | 'malformed'>} sourceFailures by source step
 * @property {Map<string, 'reject' | 'malformed'>} subFailures by `${subId}:${step}`
 */

/**
 * @param {unknown} err
 * @returns {string}
 */
const formatError = (err) => {
  if (err instanceof AggregateError) return 'Aggregate[' + err.errors.map(item => formatError(item)).join(',') + ']';
  if (err instanceof Error) return err.name + ':' + err.message;
  return 'non-error:' + String(err);
};

/**
 * @param {Scheduler} s
 * @returns {Scenario}
 */
const makeScenario = (s) => {
  /** @type {Mode} */
  const mode = s.pick(/** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered']));
  /** @type {ErrorsOption} */
  const errors = mode === 'unordered'
    ? s.pick(/** @type {const} */ (['fail-fast', 'fail-eventually']))
    : s.pick(/** @type {const} */ (['fail-fast', 'fail-eventually', 'fail-in-order']));
  const bufferSize = s.pick([1, 2, 3, 6, 16]);
  const count = s.random() < 0.05 ? 0 : 1 + s.int(12);
  const style = s.pick(/** @type {const} */ (['plain', 'gen', 'mixed']));

  /** @type {ItemKind[]} */
  const kinds = [];
  /** @type {number[]} */
  const fan = [];
  for (let item = 0; item < count; item++) {
    const generator = style === 'gen' || (style === 'mixed' && s.random() < 0.5);
    /** @type {ItemKind} */
    let kind;
    if (generator) {
      kind = s.random() < 0.25 ? 'genSlow' : 'gen';
    } else {
      const roll = s.random();
      kind = roll < 0.06 ? 'reject' : (roll < 0.1 ? 'throw' : 'plain');
    }
    kinds.push(kind);
    fan.push(s.int(5));
  }
  // One iterable shared across two items, and a callback returning the
  // source iterator itself.
  if (count >= 2 && s.random() < 0.15) {
    const first = s.int(count);
    const second = s.int(count);
    kinds[first] = 'shared';
    kinds[second] = 'shared';
  }
  if (count >= 1 && s.random() < 0.08) kinds[s.int(count)] = 'self';

  /** @type {Map<number, 'reject' | 'malformed'>} */
  const sourceFailures = new Map();
  if (s.random() < 0.1) sourceFailures.set(s.int(count + 1), s.random() < 0.6 ? 'reject' : 'malformed');

  /** @type {Map<string, 'reject' | 'malformed'>} */
  const subFailures = new Map();
  for (let item = 0; item < count; item++) {
    if (s.random() < 0.08) subFailures.set(`${item}:${s.int(5)}`, s.random() < 0.6 ? 'reject' : 'malformed');
  }
  if (s.random() < 0.1) subFailures.set(`S:${s.int(4)}`, s.random() < 0.6 ? 'reject' : 'malformed');

  return { bufferSize, count, errors, fan, kinds, mode, sourceFailures, subFailures };
};

/**
 * A hand-written async iterator whose steps are scheduler tasks, settled in
 * call order (FIFO, like an async generator).
 *
 * @param {Scheduler} s
 * @param {string} name trace label prefix
 * @param {(step: number) => (resolve: (value: unknown) => void, reject: (reason: unknown) => void) => void} outcome
 * @param {(step: number) => number} weight
 * @returns {AsyncIterableIterator<unknown>}
 */
const makeIterator = (s, name, outcome, weight) => {
  let calls = 0;
  /** @type {number[]} */
  const inFlight = [];
  /** @type {AsyncIterableIterator<unknown>} */
  const iterator = {
    [Symbol.asyncIterator]: () => {
      s.record(`${name}[Symbol.asyncIterator]`);
      return iterator;
    },
    next: () => {
      const step = calls++;
      inFlight.push(step);
      return s.task(`${name}.next#${step}`, (resolve, reject) => {
        inFlight.splice(inFlight.indexOf(step), 1);
        outcome(step)(/** @type {(value: unknown) => void} */ (resolve), reject);
      }, { weight: weight(step), settleable: () => inFlight[0] === step });
    },
    'return': () => s.task(`${name}.return`, (resolve) => resolve({ done: true, value: undefined })),
  };
  return iterator;
};

/**
 * @param {Library} lib
 * @param {number} seed
 * @returns {Promise<{ scenario: Scenario, trace: string[] }>}
 */
const runCase = async (lib, seed) => {
  const s = createScheduler(seed);
  const scenario = makeScenario(s);
  const { count, fan, kinds, sourceFailures, subFailures } = scenario;

  /**
   * @param {string} id
   * @param {number} values
   * @param {boolean} slowFirst
   * @returns {AsyncIterableIterator<unknown>}
   */
  const makeSub = (id, values, slowFirst) => makeIterator(s, `sub${id}`, (step) => (resolve, reject) => {
    // A failure scheduled on the terminal pull (step === values) fails it
    // instead of ending the iterator: checked before the done branch.
    const failure = subFailures.get(`${id}:${step}`);
    if (failure === 'reject') reject(new Error(`sub${id}-fail#${step}`));
    else if (failure === 'malformed') resolve(7);
    else if (step >= values) resolve({ done: true, value: undefined });
    else resolve({ done: false, value: `s${id}.${step}` });
  }, (step) => (slowFirst && step === 0 ? 0.1 : 1));

  const source = makeIterator(s, 'src', (step) => (resolve, reject) => {
    // As above: a failure scheduled at step === count fails the terminal pull.
    const failure = sourceFailures.get(step);
    if (failure === 'reject') reject(new Error(`src-fail#${step}`));
    else if (failure === 'malformed') resolve(42);
    else if (step >= count) resolve({ done: true, value: undefined });
    else resolve({ done: false, value: step });
  }, () => 1);

  /** @type {AsyncIterableIterator<unknown> | undefined} */
  let shared;

  /**
   * @param {unknown} rawItem
   * @param {{ signal: AbortSignal }} options
   * @returns {unknown}
   */
  const callback = (rawItem, { signal }) => {
    const item = /** @type {number} */ (rawItem);
    s.record(`cb(${item}) aborted=${signal.aborted}`);
    signal.addEventListener('abort', () => s.record(`signal cb(${item}) ${formatError(signal.reason)}`), { once: true });
    switch (kinds[item]) {
      case 'throw':
        throw new Error(`cb-throw#${item}`);
      case 'reject':
        return s.task(`cb#${item}`, (_resolve, reject) => reject(new Error(`cb-fail#${item}`)));
      case 'gen':
        return makeSub(String(item), fan[item] ?? 0, false);
      case 'genSlow':
        return makeSub(String(item), fan[item] ?? 0, true);
      case 'shared':
        shared ??= makeSub('S', 3, false);
        return shared;
      case 'self':
        return source;
      default:
        return s.task(`cb#${item}`, (resolve) => resolve(`v${item}`));
    }
  };

  const controller = new AbortController();
  const iterator = lib.bufferedAsyncMap(source, callback, {
    mode: scenario.mode,
    // The options union ties errors to mode; the scenario pairs them validly.
    errors: /** @type {*} */ (scenario.errors),
    bufferSize: scenario.bufferSize,
    signal: controller.signal,
  });

  let pulls = 0;
  let outstanding = 0;
  let finished = false;
  let returned = false;
  let aborted = false;

  // Each outcome is recorded the moment it settles; the driver never awaits it.
  const pull = async () => {
    const id = pulls++;
    outstanding += 1;
    s.record(`pull#${id}`);
    try {
      const result = await iterator.next();
      outstanding -= 1;
      if (result.done) {
        finished = true;
        s.record(`pull#${id} done ${JSON.stringify(result.value)}`);
      } else {
        s.record(`pull#${id} value ${JSON.stringify(result.value)}`);
      }
    } catch (err) {
      outstanding -= 1;
      s.record(`pull#${id} reject ${formatError(err)}`);
    }
  };

  const close = async () => {
    s.record('return');
    try {
      s.record(`return -> ${JSON.stringify(await iterator.return())}`);
    } catch (err) {
      s.record(`return reject ${formatError(err)}`);
    }
  };

  // Random phase: settle batches, bursts of pulls, an occasional close or
  // abort, with 0-5 microtask turns after each step and never a macrotask.
  const steps = 10 + s.int(50);
  for (let step = 0; step < steps; step++) {
    if (finished) break;
    const roll = s.random();
    if (roll < 0.98) {
      if (roll < 0.58) {
        s.settleBatch(1 + s.int(3));
      } else {
        const burst = 1 + s.int(3);
        for (let i = 0; i < burst; i++) pull();
      }
    } else if (roll < 0.99) {
      if (!returned) {
        returned = true;
        close();
      }
    } else if (!aborted) {
      aborted = true;
      s.record('abort');
      controller.abort(new Error('ext-abort'));
    }
    await s.microtasks(s.int(6));
  }

  // Tail: keep one pull outstanding until done, settle one task at a time.
  let stuck = 0;
  for (let step = 0; step < 4000; step++) {
    if (finished && outstanding === 0 && s.pending.length === 0) break;
    if (!finished && outstanding === 0) pull();
    if (s.settleBatch(1) === 0) {
      const before = s.trace.length;
      // Nothing settleable: let every queued microtask run.
      await new Promise(resolve => { setImmediate(resolve); });
      if (s.trace.length === before && s.settleable().length === 0) {
        stuck += 1;
        if (stuck > 2) {
          s.record(`stuck outstanding=${outstanding} pending=${s.pending.map(item => item.label).join(',')}`);
          break;
        }
      }
      continue;
    }
    stuck = 0;
    await s.microtasks(s.int(6));
  }
  await new Promise(resolve => { setImmediate(resolve); });
  s.record(`end pending=${s.pending.length}`);
  s.close();

  return { scenario, trace: s.trace };
};

/**
 * @param {string} location a path, optionally with a `?query` (a second module instance)
 * @returns {Promise<Library>}
 */
const load = async (location) => {
  const [file = '', query] = location.split('?');
  const href = file.startsWith('file:') ? file : pathToFileURL(file).href;
  return import(query === undefined ? href : `${href}?${query}`);
};

/* eslint-disable n/no-process-env -- deliberate local knobs: the reference build and the case range */
const referencePath = process.env['BAI_REFERENCE'];
const candidatePath = process.env['BAI_CANDIDATE'];
const caseCountRaw = process.env['DIFF_CASES'];
const seedOffsetRaw = process.env['DIFF_SEED'];
const stopAtFirst = process.env['DIFF_STOP_AT_FIRST'] === '1';
const dumpCase = process.env['DIFF_DUMP'];
/* eslint-enable n/no-process-env */

// Bad values must fail loudly: NaN, 0 or a negative count would run zero
// cases and pass vacuously ('' counts as unset, as in test/fc-harness.js).
const caseCount = (caseCountRaw === undefined || caseCountRaw === '') ? 300 : Number(caseCountRaw);
if (!Number.isSafeInteger(caseCount) || caseCount <= 0) {
  throw new Error(`Invalid DIFF_CASES: ${JSON.stringify(caseCountRaw)} — expected a positive integer`);
}
const seedOffset = (seedOffsetRaw === undefined || seedOffsetRaw === '') ? 0 : Number(seedOffsetRaw);
// The scheduler's PRNG takes the seed modulo 2^32, so every case seed must
// stay within one 32-bit range to keep the cases distinct.
if (!Number.isSafeInteger(seedOffset) || seedOffset < 0 || seedOffset + caseCount > 4_294_967_296) {
  throw new TypeError(`Invalid DIFF_SEED: ${JSON.stringify(seedOffsetRaw)} — expected an integer from 0 to 2^32 - DIFF_CASES`);
}

describe('differential order check against a reference build', () => {
  it('produces the same trace as the reference, case for case', async function () {
    if (!referencePath) {
      this.skip();
      return;
    }
    this.timeout(0);

    const reference = await load(referencePath);
    const candidate = await load(candidatePath || new URL('../index.js', import.meta.url).href);
    const cases = caseCount;

    /** @type {string[]} */
    const reports = [];
    let diffs = 0;
    /** @type {number | undefined} */
    let firstDiff;
    let events = 0;

    for (let index = 0; index < cases; index++) {
      const seed = seedOffset + index;
      const expected = await runCase(reference, seed);
      const actual = await runCase(candidate, seed);
      events += expected.trace.length;
      if (dumpCase !== undefined && Number(dumpCase) === index) {
        // eslint-disable-next-line no-console -- an explicitly requested dump
        console.log(JSON.stringify(expected.scenario, (_key, value) => (value instanceof Map ? [...value] : value)) + '\n' + expected.trace.join('\n'));
      }
      const length = Math.max(expected.trace.length, actual.trace.length);
      let at = -1;
      for (let i = 0; i < length; i++) {
        if (expected.trace[i] !== actual.trace[i]) {
          at = i;
          break;
        }
      }
      if (at === -1) continue;

      diffs += 1;
      firstDiff ??= index;
      if (reports.length < 3) {
        const { scenario } = expected;
        reports.push([
          `case ${index} (seed ${seed}) diverges at event ${at}:`,
          `  ${JSON.stringify({ ...scenario, sourceFailures: [...scenario.sourceFailures], subFailures: [...scenario.subFailures] })}`,
          ...expected.trace.slice(Math.max(0, at - 6), at).map(event => `    = ${event}`),
          `  reference: ${expected.trace[at]}`,
          `  candidate: ${actual.trace[at]}`,
        ].join('\n'));
      }
      if (stopAtFirst) break;
    }

    // eslint-disable-next-line no-console -- the summary is the harness's output
    console.log(`differential: ${cases} cases (${events} reference events), ${diffs} diverging, first at ${firstDiff ?? 'none'}${reports.length ? '\n' + reports.join('\n') : ''}`);
    diffs.should.equal(0, reports.join('\n'));
  });

  // Cases the differential found, pinned as plain examples so `npm test` guards
  // them without a reference build. Each names its seed and asserts the
  // scenario it generates, so a change to the harness's generator fails here
  // loudly instead of silently pinning some other case.
  describe('pinned cases (no reference build needed)', () => {
    // A shared iterable that ended while a slot was chained behind its last
    // step leaves that chained slot's promise, settled, as its newest step
    // (the iterator record's `tail`). When a later item hands the same
    // iterable out again, its first slot chains onto that settled step and
    // calls next() one microtask turn later than a direct step would.
    // Dropping the stale step early moves that call: deleting it once the
    // iterator has nothing in flight diverged in 5 of 20000 differential
    // cases (these two among them), a Map deleting it in the chained step's
    // done arm in 8.
    for (const { after, before, scenario, seed } of [
      {
        after: 'create subS.next#4',
        before: 'settle sub4.next#0',
        scenario: '{"bufferSize":3,"count":9,"errors":"fail-eventually","fan":[0,1,4,2,0,1,0,0,3],"kinds":["gen","gen","shared","plain","genSlow","shared","plain","gen","gen"],"mode":"unordered","sourceFailures":[],"subFailures":[]}',
        seed: 2836,
      },
      {
        after: 'create subS.next#4',
        before: 'pull#7 value "s3.1"',
        scenario: '{"bufferSize":3,"count":5,"errors":"fail-fast","fan":[2,3,1,3,3],"kinds":["genSlow","shared","gen","gen","shared"],"mode":"unordered","sourceFailures":[],"subFailures":[["1:1","reject"]]}',
        seed: 13_227,
      },
    ]) {
      it(`steps a re-admitted shared iterable after its settled stale step (seed ${seed})`, async () => {
        const library = await load(candidatePath || new URL('../index.js', import.meta.url).href);
        const { scenario: generated, trace } = await runCase(library, seed);

        JSON.stringify(generated, (_key, value) => (value instanceof Map ? [...value] : value)).should.equal(scenario);
        trace.should.include(before);
        trace.should.include(after);
        trace.indexOf(before).should.be.below(trace.indexOf(after));
      });
    }

    // Items 0 and 4 hand out the same iterable, so it sits in the rotation
    // twice, with sub1 between the two occurrences and sub6 newest. When it
    // ends, its newest occurrence leaves and the older one stays behind sub1,
    // so the balancing pick steps sub1 before shared's stale occurrence.
    // Dropping the oldest occurrence instead (lastIndexOf on the
    // newest-first rotation) steps subS first: 2 of 20000 differential
    // cases, this the first.
    // The readable shape is "should drop the newest occurrence of a shared
    // iterable" in test/values.spec.js.
    it('drops the newest occurrence of a shared iterable that ends while in the rotation twice (seed 16437)', async () => {
      const library = await load(candidatePath || new URL('../index.js', import.meta.url).href);
      const { scenario: generated, trace } = await runCase(library, 16_437);

      JSON.stringify(generated, (_key, value) => (value instanceof Map ? [...value] : value)).should.equal(
        '{"bufferSize":6,"count":7,"errors":"fail-fast","fan":[4,3,0,1,1,0,4],"kinds":["shared","gen","plain","plain","shared","gen","gen"],"mode":"unordered","sourceFailures":[],"subFailures":[]}'
      );
      trace.should.include('create sub1.next#3');
      trace.should.include('create subS.next#4');
      trace.indexOf('create sub1.next#3').should.be.below(trace.indexOf('create subS.next#4'));
    });

    // Item 0 hands the source back as its result and item 1 hands out a
    // generator, so the ordered rotation holds the source with sub1 joined
    // above it. Ordered mode feeds from the newest entry, so sub1 is stepped
    // next. Feeding from the oldest instead (the rotation's far end) steps
    // the source again first: 81 of
    // 20000 differential cases, this the first.
    it('feeds an ordered rotation from its newest entry when the source sits below it (seed 22)', async () => {
      const library = await load(candidatePath || new URL('../index.js', import.meta.url).href);
      const { scenario: generated, trace } = await runCase(library, 22);

      JSON.stringify(generated, (_key, value) => (value instanceof Map ? [...value] : value)).should.equal(
        '{"bufferSize":2,"count":5,"errors":"fail-fast","fan":[3,0,0,2,3],"kinds":["self","genSlow","shared","shared","plain"],"mode":"ordered","sourceFailures":[],"subFailures":[]}'
      );
      trace.should.include('create sub1.next#0');
      trace.should.include('create src.next#3');
      trace.indexOf('create sub1.next#0').should.be.below(trace.indexOf('create src.next#3'));
    });
  });
});
