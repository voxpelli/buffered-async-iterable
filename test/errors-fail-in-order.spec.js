import chai from 'chai';
import sinon from 'sinon';

import {
  bufferedAsyncMap,
} from '../index.js';
import {
  collectNextOutcomes,
  expectSingleRejectionThenDone,
  lockHoldingCallbacks,
  promisableTimeout,
  yieldValuesOverTime,
} from './utils.js';

chai.should();

// errors: 'fail-in-order' — the successful prefix in source order, then the
// error of the earliest failing source position. The boundary rules:
// - admission (pulling new source items) stops at the first observed
//   failure; a pull already in flight dispatches if its item lies before the
//   failing position (a source may answer out of call order) and is dropped
//   past it;
// - positions before the boundary keep progressing; positions after it are
//   never stepped again and are returned at cleanup, or (eagerly-ordered)
//   earlier: once every lane up to the boundary has dispatched and none of
//   them holds the same iterator;
// - the boundary moves earlier when an earlier position fails later;
// - the shared signal aborts only at terminal commitment, when the consumer
//   reaches the boundary (or an external abort wins first).

const ORDERED_MODES = /** @type {const} */ (['ordered', 'eagerly-ordered']);

/**
 * @param {Array<{ rejected: boolean, value: unknown }>} outcomes
 * @returns {unknown[]}
 */
const deliveredValues = (outcomes) => outcomes
  .filter(o => !o.rejected && !(/** @type {IteratorResult<unknown>} */ (o.value).done))
  .map(o => /** @type {IteratorYieldResult<unknown>} */ (o.value).value);

/**
 * The outcomes from the first terminal one on, which must be the rejection:
 * a `done` before it (an iterator that ended, then delivered more) or no
 * terminal outcome at all fails here, so every caller's
 * expectSingleRejectionThenDone checks the full tail.
 *
 * @param {Array<{ rejected: boolean, value: unknown }>} outcomes
 * @returns {Array<{ rejected: boolean, value: unknown }>}
 */
const afterValues = (outcomes) => {
  const first = outcomes.findIndex(o => o.rejected || /** @type {IteratorResult<unknown>} */ (o.value).done);
  if (first === -1) {
    throw new Error(`Expected a terminal outcome, saw only values: ${JSON.stringify(outcomes)}`);
  }
  if (!outcomes[first]?.rejected) {
    throw new Error(`Expected the first terminal outcome to be the rejection, saw ${JSON.stringify(outcomes[first])}`);
  }
  return outcomes.slice(first);
};

/**
 * Lane bodies: each yields `count` values `delay` ms apart, and fails
 * (after its yields) at `failAt` ms when given one. Steps are counted
 * per lane; `finally` is recorded so cleanup can be asserted.
 *
 * @param {Record<number, { count: number, delay: number, failAt?: number }>} plan
 * @param {Record<number, number>} steps
 * @param {string[]} finalized
 * @param {Record<number, Error>} errorsByItem
 * @returns {(item: number) => AsyncGenerator<string>}
 */
const lanes = (plan, steps, finalized, errorsByItem) => async function * (item) {
  const { count, delay, failAt } = /** @type {{ count: number, delay: number, failAt?: number }} */ (plan[item]);
  try {
    if (failAt !== undefined && count === 0) {
      await promisableTimeout(failAt);
      throw errorsByItem[item];
    }
    for (let i = 0; i < count; i++) {
      await promisableTimeout(delay);
      steps[item] = (steps[item] ?? 0) + 1;
      yield `${item}.${i}`;
    }
    if (failAt !== undefined) throw errorsByItem[item];
  } finally {
    finalized.push(`finally ${item}`);
  }
};

/**
 * Fans out at dispatch (callable Symbol.asyncIterator) and settles to
 * `target` after `delay`.
 *
 * @param {unknown} target
 * @param {number} delay
 * @returns {AsyncIterable<string>}
 */
const settlesLateTo = (target, delay) => /** @type {AsyncIterable<string>} */ (/** @type {unknown} */ ({
  async * [Symbol.asyncIterator] () { yield 'never-seen'; },
  /** @param {(value: unknown) => void} resolve */
  // eslint-disable-next-line unicorn/no-thenable
  then (resolve) { setTimeout(() => resolve(target), delay); },
}));

describe('bufferedAsyncMap() errors: fail-in-order', () => {
  /** @type {import('sinon').SinonFakeTimers} */
  let clock;

  beforeEach(() => {
    clock = sinon.useFakeTimers();
  });

  afterEach(() => {
    sinon.restore();
  });

  for (const mode of ORDERED_MODES) {
    describe(`mode: ${mode}`, () => {
      it('delivers the successful prefix, then the earliest failing position, and nothing after it', async () => {
        const fatal = new Error('item 3');
        const iterator = bufferedAsyncMap([0, 1, 2, 3, 4, 5], async (item) => {
          if (item === 3) {
            await promisableTimeout(5);
            throw fatal;
          }
          await promisableTimeout(item === 0 ? 30 : 20);
          return item;
        }, { mode, errors: 'fail-in-order', bufferSize: 6 });

        const flow = collectNextOutcomes(iterator, 8);
        await clock.runAllAsync();
        const outcomes = await flow;

        deliveredValues(outcomes).should.deep.equal([0, 1, 2]);
        expectSingleRejectionThenDone(afterValues(outcomes), fatal);
      });

      it('stops admission at the first observed failure', async () => {
        const fatal = new Error('item 1');
        /** @type {number[]} */
        const started = [];
        const iterator = bufferedAsyncMap(yieldValuesOverTime(6, 10), async (item) => {
          started.push(item);
          if (item === 1) throw fatal; // at t=10
          await promisableTimeout(100);
          return item;
        }, { mode, errors: 'fail-in-order', bufferSize: 3 });

        // Item 2's pull was already in flight at the failure; it lands at
        // t=20, past the boundary, and is not dispatched.
        await clock.tickAsync(50);
        started.should.deep.equal([0, 1]);

        const flow = collectNextOutcomes(iterator, 3);
        await clock.runAllAsync();
        const outcomes = await flow;
        deliveredValues(outcomes).should.deep.equal([0]);
        expectSingleRejectionThenDone(afterValues(outcomes), fatal);
        started.should.deep.equal([0, 1]);
      });

      it('aborts no signal before the boundary is reached, then aborts all with the error', async () => {
        const fatal = new Error('item 2');
        /** @type {AbortSignal[]} */
        const signals = [];
        const iterator = bufferedAsyncMap([0, 1, 2, 3], async (item, { signal }) => {
          signals.push(signal);
          if (item === 2) {
            await promisableTimeout(5);
            throw fatal;
          }
          await promisableTimeout(item === 0 ? 100 : 10);
          return item;
        }, { mode, errors: 'fail-in-order', bufferSize: 4 });

        const flow = collectNextOutcomes(iterator, 5);
        await clock.tickAsync(50); // item 2 failed at t=5; the head is still working
        signals.length.should.equal(4);
        signals.map(signal => signal.aborted).should.deep.equal([false, false, false, false]);

        await clock.runAllAsync();
        const outcomes = await flow;
        deliveredValues(outcomes).should.deep.equal([0, 1]);
        expectSingleRejectionThenDone(afterValues(outcomes), fatal);
        signals.map(signal => signal.reason).should.deep.equal([fatal, fatal, fatal, fatal]);
      });

      it('gives a source-pull failure its source position', async () => {
        const sourceErr = new Error('source');
        /** @returns {AsyncGenerator<number>} */
        async function * source () {
          yield 0;
          yield 1;
          throw sourceErr;
        }
        const iterator = bufferedAsyncMap(source(), async (item) => {
          await promisableTimeout(50);
          return item;
        }, { mode, errors: 'fail-in-order', bufferSize: 4 });

        const flow = collectNextOutcomes(iterator, 4);
        await clock.runAllAsync();
        const outcomes = await flow;
        deliveredValues(outcomes).should.deep.equal([0, 1]);
        expectSingleRejectionThenDone(afterValues(outcomes), sourceErr);
      });

      it('swallows its error when an abort listener closes the iterator during the commit, after cleanup', async () => {
        const fatal = new Error('item 1');
        /** @type {string[]} */
        const log = [];

        /** @returns {AsyncGenerator<number>} */
        async function * source () {
          try {
            yield 0;
            yield 1;
            yield 2;
          } finally {
            log.push('source finally');
          }
        }

        /** @type {import('../index.js').BufferedAsyncIterableIterator<number>} */
        const iterator = bufferedAsyncMap(source(), async (item, { signal }) => {
          // Runs synchronously inside the commit, when the consumer
          // reaches the boundary.
          signal.addEventListener('abort', () => { iterator.return(); });
          if (item === 1) throw fatal;
          await promisableTimeout(10);
          return item;
        }, { mode, errors: 'fail-in-order', bufferSize: 3 });

        const flow = (async () => {
          const outcomes = await collectNextOutcomes(iterator, 3);
          log.push('pulls settled');
          return outcomes;
        })();
        await clock.runAllAsync();
        const outcomes = await flow;

        deliveredValues(outcomes).should.deep.equal([0]);
        outcomes.slice(1).should.deep.equal([
          { rejected: false, value: { done: true, value: undefined } },
          { rejected: false, value: { done: true, value: undefined } },
        ]);
        log.should.deep.equal(['source finally', 'pulls settled']);
      });

      it('still rejects the pending next() that reached the failure when the iterator is closed during its cleanup', async () => {
        const fatal = new Error('item 1');
        /** @type {string[]} */
        const log = [];

        /** @returns {AsyncGenerator<number>} */
        async function * source () {
          try {
            yield 0;
            yield 1;
            yield 2;
          } finally {
            await promisableTimeout(50);
            log.push('source finally');
          }
        }

        const iterator = bufferedAsyncMap(source(), async (item) => {
          if (item === 1) throw fatal;
          await promisableTimeout(5);
          return item;
        }, { mode, errors: 'fail-in-order', bufferSize: 3 });

        const first = iterator.next();
        await clock.tickAsync(10);
        const firstResult = await first;
        chai.expect(firstResult.done, 'a value, not done').to.not.equal(true);
        chai.expect(firstResult.value).to.equal(0);

        // This pull reaches the failure, commits and takes the error, then
        // waits for cleanup, which the source's finally holds up for 50 ms.
        /** @type {{ settled: boolean, rejected: boolean, value: unknown }} */
        const pending = { settled: false, rejected: false, value: undefined };
        (async () => {
          try {
            pending.value = await iterator.next();
          } catch (err) {
            pending.rejected = true;
            pending.value = err;
          }
          pending.settled = true;
          log.push('pending next settled');
        })();
        await clock.tickAsync(10);
        pending.settled.should.equal(false);

        // A close now no longer suppresses the error: that next() took it.
        const closed = iterator.return();
        await clock.runAllAsync();
        const closedResult = await closed;
        closedResult.should.deep.equal({ done: true, value: undefined });
        log.should.deep.equal(['source finally', 'pending next settled']);
        pending.rejected.should.equal(true);
        chai.expect(pending.value).to.equal(fatal);
        const rest = await collectNextOutcomes(iterator, 2);
        rest.should.deep.equal([
          { rejected: false, value: { done: true, value: undefined } },
          { rejected: false, value: { done: true, value: undefined } },
        ]);
      });

      for (const [label, failing] of /** @type {const} */ ([['1', [1]], ['0, 1', [0, 1]]])) {
        it(`dispatches a pull before the boundary that settles after a later failure (failing items: ${label})`, async () => {
          // A legal async iterator answering next() out of call order: the
          // first pull settles after the second item has failed, and the
          // third later still.
          const delays = [20, 1, 30];
          let calls = 0;
          /** @type {AsyncIterableIterator<number>} */
          const source = {
            [Symbol.asyncIterator] () { return source; },
            async next () {
              const call = calls++;
              await promisableTimeout(delays[call] ?? 0);
              return call < 3 ? { done: false, value: call } : { done: true, value: undefined };
            },
          };
          const errs = [new Error('item 0'), new Error('item 1')];
          /** @type {number[]} */
          const started = [];
          const iterator = bufferedAsyncMap(source, (item) => {
            started.push(item);
            if (/** @type {readonly number[]} */ (failing).includes(item)) throw errs[item];
            return item;
          }, { mode, errors: 'fail-in-order', bufferSize: 3 });

          const flow = collectNextOutcomes(iterator, 3);
          await clock.runAllAsync();
          const outcomes = await flow;

          // Item 0 is before the boundary: dispatched, and either delivered
          // or itself the earliest failure. Item 2 is past it: never
          // dispatched.
          if (failing.length === 1) {
            deliveredValues(outcomes).should.deep.equal([0]);
            expectSingleRejectionThenDone(afterValues(outcomes), errs[1]);
          } else {
            deliveredValues(outcomes).should.deep.equal([]);
            expectSingleRejectionThenDone(afterValues(outcomes), errs[0]);
          }
          started.should.deep.equal([1, 0]);
        });
      }

      it('lets an external abort win before the boundary is reached', async () => {
        const fatal = new Error('item 1');
        const reason = new Error('external');
        const ac = new AbortController();
        const iterator = bufferedAsyncMap([0, 1, 2], async (item) => {
          if (item === 1) throw fatal;
          await promisableTimeout(100);
          return item;
        }, { mode, errors: 'fail-in-order', signal: ac.signal });

        const flow = collectNextOutcomes(iterator, 3);
        await clock.tickAsync(50); // item 1 has failed; item 0 is still the head
        ac.abort(reason);
        await clock.runAllAsync();
        expectSingleRejectionThenDone(await flow, reason);
      });
    });
  }

  describe("mode: 'eagerly-ordered' lanes", () => {
    it('keeps lanes before the boundary progressing, stops lanes after it, and returns them', async () => {
      const fatal = new Error('lane 2');
      /** @type {Record<number, number>} */
      const steps = {};
      /** @type {string[]} */
      const finalized = [];
      const callback = lanes({
        '0': { count: 3, delay: 30 }, // slow head
        '1': { count: 3, delay: 1 }, // before the boundary
        '2': { count: 0, delay: 0, failAt: 5 }, // the boundary
        '3': { count: 50, delay: 1 }, // after the boundary
      }, steps, finalized, { '2': fatal });

      // A lookahead far above what the lanes yield: the boundary, not the
      // lookahead, is what stops lane 3.
      const iterator = bufferedAsyncMap([0, 1, 2, 3], callback, { mode: 'eagerly-ordered', errors: 'fail-in-order', lookahead: 100, bufferSize: 4 });

      const flow = collectNextOutcomes(iterator, 10);
      await clock.tickAsync(10);
      // Lane 3 stepped once a ms until the failure at t=5 (a step in flight
      // then still completes), and never again.
      const lane3StepsAtBoundary = steps[3];
      chai.expect(lane3StepsAtBoundary).to.be.within(1, 6);

      await clock.runAllAsync();
      const outcomes = await flow;

      deliveredValues(outcomes).should.deep.equal(['0.0', '0.1', '0.2', '1.0', '1.1', '1.2']);
      expectSingleRejectionThenDone(afterValues(outcomes), fatal);
      chai.expect(steps[3]).to.equal(lane3StepsAtBoundary);
      finalized.toSorted().should.deep.equal(['finally 0', 'finally 1', 'finally 2', 'finally 3']);
    });

    for (const lookahead of [1, 2, 3]) {
      it(`closes a lane past the boundary that holds a resource the head needs (lookahead: ${lookahead})`, async () => {
        // Item 2 takes the lock at t=1 and yields at t=21; the head, item 0,
        // waits for it from t=5; item 1 fails at t=3. Lane 2 is past the
        // boundary and never stepped again: closed only at cleanup, it would
        // keep the lock from the head, and the consumer never reaches the
        // boundary. Closed once every lane up to the boundary has dispatched
        // (none of them holds its iterator), it releases the lock.
        const boom = new Error('boom');
        const { callback, finalized, returns } = lockHoldingCallbacks({ delays: [5, 3, 1], error: boom, failItem: 1 });
        const iterator = bufferedAsyncMap([0, 1, 2], callback, { mode: 'eagerly-ordered', errors: 'fail-in-order', lookahead });

        let settled = false;
        const flow = (async () => {
          const outcomes = await collectNextOutcomes(iterator, 5);
          settled = true;
          return outcomes;
        })();
        await clock.runAllAsync();

        settled.should.equal(true, 'a next() is still pending');
        const outcomes = await flow;
        deliveredValues(outcomes).should.deep.equal(['0.a', '0.b']);
        expectSingleRejectionThenDone(afterValues(outcomes), boom);
        finalized.toSorted().should.deep.equal(['finally 0', 'finally 2']);
        // Item 0's generator ran to its end: only item 2's is returned.
        returns.should.deep.equal({ '0': 0, '2': 1 });
      });
    }

    it('moves the boundary earlier when an earlier lane fails later', async () => {
      const early = new Error('lane 1, fails at t=40');
      const late = new Error('lane 3, fails at t=5');
      /** @type {Record<number, number>} */
      const steps = {};
      /** @type {string[]} */
      const finalized = [];
      const callback = lanes({
        '0': { count: 2, delay: 100 }, // slow head
        '1': { count: 2, delay: 20, failAt: 40 }, // yields at t=20 and 40, then fails
        '2': { count: 50, delay: 10 },
        '3': { count: 0, delay: 0, failAt: 5 },
      }, steps, finalized, { '1': early, '3': late });

      const iterator = bufferedAsyncMap([0, 1, 2, 3], callback, { mode: 'eagerly-ordered', errors: 'fail-in-order', lookahead: 100, bufferSize: 4 });

      const flow = collectNextOutcomes(iterator, 8);
      await clock.runAllAsync();
      const outcomes = await flow;

      deliveredValues(outcomes).should.deep.equal(['0.0', '0.1', '1.0', '1.1']);
      expectSingleRejectionThenDone(afterValues(outcomes), early);
      // Lane 2 sat between the two boundaries: it kept stepping (every 10 ms)
      // while lane 3 was the boundary, and stopped when lane 1 failed at t=40.
      chai.expect(steps[2]).to.be.within(3, 5);
      finalized.toSorted().should.deep.equal(['finally 0', 'finally 1', 'finally 2', 'finally 3']);
    });

    it('closes a lane past the boundary whose callback settles after the failure, exactly once', async () => {
      const fatal = new Error('lane 1');
      const returned = sinon.spy();

      /**
       * An endless iterator, handed off late: the callback result fans out at
       * dispatch (callable Symbol.asyncIterator) and settles after `delay`.
       *
       * @param {number} item
       * @param {number} delay
       * @returns {AsyncIterable<string>}
       */
      const lateIterator = (item, delay) => {
        const endless = {
          next: async () => ({ done: false, value: `${item}` }),
          'return': async () => {
            returned(item);
            return { done: true, value: undefined };
          },
          [Symbol.asyncIterator] () { return endless; },
        };
        return /** @type {AsyncIterable<string>} */ (/** @type {unknown} */ ({
          async * [Symbol.asyncIterator] () { yield 'never-seen'; },
          /** @param {(value: unknown) => void} resolve */
          // eslint-disable-next-line unicorn/no-thenable
          then (resolve) { setTimeout(() => resolve(endless), delay); },
        }));
      };

      // Lane 2 is dispatched at t=0, lane 1 fails at t=10, and lane 2's
      // callback settles at t=20, past the boundary.
      const iterator = bufferedAsyncMap([0, 1, 2], (item) => {
        if (item === 1) {
          return (async () => {
            await promisableTimeout(10);
            throw fatal;
          })();
        }
        return lateIterator(item, item === 0 ? 50 : 20);
      }, { mode: 'eagerly-ordered', errors: 'fail-in-order', bufferSize: 3 });

      const flow = collectNextOutcomes(iterator, 3);
      await clock.runAllAsync();
      const outcomes = await flow;
      // Lane 0 never ends, so the boundary is never reached: close it.
      await iterator.return();

      deliveredValues(outcomes).should.deep.equal(['0', '0', '0']);
      returned.args.map(args => args[0]).toSorted().should.deep.equal([0, 2]);
    });

    for (const owner of /** @type {const} */ (['materialized', 'still settling'])) {
      it(`does not truncate an earlier lane by closing a late past-boundary result it owns (owner ${owner})`, async () => {
        const fatal = new Error('lane 1');
        /** @type {string[]} */
        const finalized = [];

        /** @returns {AsyncGenerator<string>} */
        async function * sharedGenerator () {
          try {
            for (let i = 0; i < 4; i++) {
              await promisableTimeout(10);
              yield `s${i}`;
            }
          } finally {
            finalized.push('shared');
          }
        }
        const shared = sharedGenerator();

        // Lane 1 fails at t=5; lane 2's callback settles to the iterator
        // lane 0 delivers from at t=15, past the boundary. Lane 0's own
        // callback settles at once, or at t=30 (after lane 2's).
        const iterator = bufferedAsyncMap([0, 1, 2], (item) => {
          if (item === 0) return owner === 'materialized' ? shared : settlesLateTo(shared, 30);
          if (item === 1) {
            return (async () => {
              await promisableTimeout(5);
              throw fatal;
            })();
          }
          return settlesLateTo(shared, 15);
        }, { mode: 'eagerly-ordered', errors: 'fail-in-order', bufferSize: 3 });

        const flow = collectNextOutcomes(iterator, 6);
        await clock.runAllAsync();
        const outcomes = await flow;

        deliveredValues(outcomes).should.deep.equal(['s0', 's1', 's2', 's3']);
        expectSingleRejectionThenDone(afterValues(outcomes), fatal);
        finalized.should.deep.equal(['shared']);
      });
    }

    it('keeps a past-boundary lane\'s iterator open while an earlier callback may still settle to it', async () => {
      // Lane 2 holds the shared generator past the boundary (lane 1 fails at
      // t=5) and has stepped it once; lane 0's callback settles to the same
      // generator only at t=30. The early close waits for every lane up to
      // the boundary to dispatch: closed at t=5, lane 0 would deliver nothing.
      const fatal = new Error('lane 1');
      let returns = 0;
      /** @type {string[]} */
      const finalized = [];
      const generator = (async function * () {
        try {
          for (let i = 0; i < 3; i++) yield `s${i}`;
        } finally {
          finalized.push('shared');
        }
      })();
      /** @type {AsyncIterableIterator<string>} */
      const shared = {
        next: () => generator.next(),
        'return': () => {
          returns += 1;
          return generator.return();
        },
        [Symbol.asyncIterator]: () => shared,
      };

      const iterator = bufferedAsyncMap([0, 1, 2], (item) => {
        if (item === 0) return settlesLateTo(shared, 30);
        if (item === 1) {
          return (async () => {
            await promisableTimeout(5);
            throw fatal;
          })();
        }
        return shared;
      }, { mode: 'eagerly-ordered', errors: 'fail-in-order', bufferSize: 3 });

      const flow = collectNextOutcomes(iterator, 4);
      await clock.runAllAsync();
      const outcomes = await flow;

      // s0 went to lane 2, past the boundary.
      deliveredValues(outcomes).should.deep.equal(['s1', 's2']);
      expectSingleRejectionThenDone(afterValues(outcomes), fatal);
      finalized.should.deep.equal(['shared']);
      returns.should.equal(1);
    });

    it('returns an iterator an earlier lane owns exactly once when a late past-boundary result is the same one', async () => {
      const fatal = new Error('lane 1');
      const returnStub = sinon.stub().resolves({ done: true, value: undefined });

      // Endless, and its next() does not end after return(): the owning lane
      // is still live when cleanup runs.
      /** @type {AsyncIterator<string> & AsyncIterable<string>} */
      const shared = {
        next: async () => ({ done: false, value: 's' }),
        'return': returnStub,
        [Symbol.asyncIterator] () { return shared; },
      };

      const iterator = bufferedAsyncMap([0, 1, 2], (item) => {
        if (item === 0) return shared;
        if (item === 1) {
          return (async () => {
            await promisableTimeout(5);
            throw fatal;
          })();
        }
        return settlesLateTo(shared, 15);
      }, { mode: 'eagerly-ordered', errors: 'fail-in-order', bufferSize: 3 });

      await clock.tickAsync(20); // lane 2 has settled past the boundary
      returnStub.callCount.should.equal(0);

      const outcomes = await collectNextOutcomes(iterator, 3);
      // Lane 0 never ends, so the boundary is never reached: close it.
      await iterator.return();

      deliveredValues(outcomes).should.deep.equal(['s', 's', 's']);
      returnStub.callCount.should.equal(1);
    });
  });

  describe("mode: 'ordered' (serial generators)", () => {
    it('is the first error of fail-eventually, without the drain or the aggregation', async () => {
      const errA = new Error('A');
      const errB = new Error('B');
      const delays = [40, 5, 10, 25, 5, 5, 5, 5];
      /** @type {Record<string, number[]>} */
      const started = { 'fail-eventually': [], 'fail-in-order': [] };

      /**
       * @param {'fail-eventually' | 'fail-in-order'} errors
       * @returns {Promise<Array<{ rejected: boolean, value: unknown }>>}
       */
      const run = async (errors) => {
        const iterator = bufferedAsyncMap([0, 1, 2, 3, 4, 5, 6, 7], async (item) => {
          started[errors]?.push(item);
          await promisableTimeout(/** @type {number} */ (delays[item]));
          if (item === 1) throw errA;
          if (item === 4) throw errB;
          return item;
        }, { mode: 'ordered', errors, bufferSize: 5 });
        const flow = collectNextOutcomes(iterator, 8);
        await clock.runAllAsync();
        return flow;
      };

      const eventually = await run('fail-eventually');
      const inOrder = await run('fail-in-order');

      // fail-eventually drains 2, 3 and 5 after the failure, then aggregates.
      deliveredValues(eventually).should.deep.equal([0, 2, 3, 5]);
      // fail-in-order stops at it: item 0, then item 1's error alone.
      deliveredValues(inOrder).should.deep.equal([0]);
      expectSingleRejectionThenDone(afterValues(inOrder), errA);
      // Item 5 was admitted at t=40 under fail-eventually; under
      // fail-in-order admission closed at t=5, when item 1 failed.
      started['fail-eventually']?.should.deep.equal([0, 1, 2, 3, 4, 5]);
      started['fail-in-order']?.should.deep.equal([0, 1, 2, 3, 4]);
    });

    it('dispatches no pull still in flight when the head generator fails', async () => {
      const fatal = new Error('generator 0');
      /** @type {number[]} */
      const started = [];
      /**
       * @param {number} item
       * @returns {AsyncGenerator<string>}
       */
      async function * generator (item) {
        yield `${item}a`;
        await promisableTimeout(10);
        throw fatal;
      }
      // A plain callback, so each dispatch is observable; item 1's pull is
      // in flight until t=50, after item 0's generator failed at t=10.
      const iterator = bufferedAsyncMap(yieldValuesOverTime(2, 50), (item) => {
        started.push(item);
        return generator(item);
      }, { mode: 'ordered', errors: 'fail-in-order', bufferSize: 2 });

      const first = iterator.next();
      await clock.tickAsync(1);
      const firstResult = await first;
      firstResult.should.deep.equal({ value: '0a' });
      // The consumer is not back yet when item 1's pull lands: only the
      // boundary keeps it from dispatching.
      await clock.tickAsync(60);
      started.should.deep.equal([0]);

      const flow = collectNextOutcomes(iterator, 2);
      await clock.runAllAsync();
      expectSingleRejectionThenDone(await flow, fatal);
      started.should.deep.equal([0]);
    });

    it('delivers a failing generator\'s yields before its error, and starts no later generator', async () => {
      const fatal = new Error('generator 1');
      /** @type {number[]} */
      const started = [];
      const iterator = bufferedAsyncMap([0, 1, 2], async function * (item) {
        started.push(item);
        yield item;
        await promisableTimeout(10);
        if (item === 1) throw fatal;
        yield item + 100;
      }, { mode: 'ordered', errors: 'fail-in-order' });

      const flow = collectNextOutcomes(iterator, 6);
      await clock.runAllAsync();
      const outcomes = await flow;

      deliveredValues(outcomes).should.deep.equal([0, 100, 1]);
      expectSingleRejectionThenDone(afterValues(outcomes), fatal);
      started.should.deep.equal([0, 1]);
    });
  });

  describe('errors: fail-in-order admission', () => {
    for (const mode of /** @type {const} */ (['ordered', 'eagerly-ordered'])) {
      it(`pulls no new source item once a failure is observed (mode: ${mode})`, async () => {
        let pulls = 0;
        const source = {
          [Symbol.asyncIterator] () { return this; },
          /** @returns {Promise<IteratorResult<number, undefined>>} */
          async next () {
            const value = pulls;
            pulls += 1;
            return { done: false, value };
          },
          'return': async () => /** @type {IteratorResult<number, undefined>} */ ({ done: true, value: undefined }),
        };
        const boom = new Error('item 1 failed');
        /** @type {PromiseWithResolvers<void>} */
        const headGate = Promise.withResolvers();

        const iterator = bufferedAsyncMap(source, async (/** @type {number} */ item) => {
          if (item === 0) await headGate.promise;
          if (item === 1) throw boom;
          return item;
        }, { bufferSize: 2, mode, errors: 'fail-in-order' });

        await clock.tickAsync(0); // item 1 has failed; item 0 is still in flight
        pulls.should.equal(2);
        headGate.resolve();

        const outcomes = await collectNextOutcomes(iterator, 3);
        outcomes.should.deep.equal([
          { rejected: false, value: { value: 0 } },
          { rejected: true, value: boom },
          { rejected: false, value: { done: true, value: undefined } },
        ]);
        chai.expect(outcomes[1]?.value).to.equal(boom);
        pulls.should.equal(2, 'admission must close at the first observed failure');
      });
    }
  });

  describe('errors: fail-in-order boundary', () => {
    for (const mode of /** @type {const} */ (['ordered', 'eagerly-ordered'])) {
      it(`keeps the boundary at the earliest failure when a later position fails after it (mode: ${mode})`, async () => {
        /** @type {PromiseWithResolvers<void>} */
        const thirdPullGate = Promise.withResolvers();
        let pulls = 0;
        // Answers next() out of call order: pull #3 (item 2) settles last.
        const source = {
          [Symbol.asyncIterator] () { return this; },
          /** @returns {Promise<IteratorResult<number, undefined>>} */
          next () {
            const item = pulls++;
            if (item > 3) return Promise.resolve({ done: true, value: undefined });
            return item === 2
              // eslint-disable-next-line promise/prefer-await-to-then -- settles this pull after the later ones
              ? thirdPullGate.promise.then(() => ({ done: false, value: item }))
              : Promise.resolve({ done: false, value: item });
          },
          'return': async () => /** @type {IteratorResult<number, undefined>} */ ({ done: true, value: undefined }),
        };
        const boom1 = new Error('item 1 failed');
        const boom3 = new Error('item 3 failed');
        /** @type {PromiseWithResolvers<void>} */
        const headGate = Promise.withResolvers();
        const callbackSpy = sinon.spy();

        const iterator = bufferedAsyncMap(source, async (/** @type {number} */ item) => {
          callbackSpy(item);
          if (item === 0) await headGate.promise;
          if (item === 1) throw boom1;
          if (item === 3) throw boom3;
          return item;
        }, { bufferSize: 4, mode, errors: 'fail-in-order' });

        await clock.tickAsync(0); // items 1 and 3 have failed, in that order
        thirdPullGate.resolve(); // item 2's pull lands past the boundary
        await clock.tickAsync(0);
        headGate.resolve();

        const outcomes = await collectNextOutcomes(iterator, 3);
        outcomes.should.deep.equal([
          { rejected: false, value: { value: 0 } },
          { rejected: true, value: boom1 },
          { rejected: false, value: { done: true, value: undefined } },
        ]);
        chai.expect(outcomes[1]?.value).to.equal(boom1);
        callbackSpy.calledWith(2).should.equal(false, 'item 2 lies past the first failure: never dispatched');
      });
    }
  });
});
