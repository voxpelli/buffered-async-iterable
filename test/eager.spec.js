import chai from 'chai';
import sinon from 'sinon';

import {
  bufferedAsyncMap,
  mergeIterables,
} from '../index.js';
import {
  callableAsyncIterable,
  collectNextOutcomes,
  expectSingleRejectionThenDone,
  promisableTimeout,
  stubAsyncIterator,
  unwrapCapturedError,
  yieldValuesOverTime,
} from './utils.js';

chai.should();

/**
 * The delivered (non-rejected, non-done) values from a collectNextOutcomes run.
 *
 * @param {Array<{ rejected: boolean, value: unknown }>} outcomes
 * @returns {unknown[]}
 */
const deliveredValues = (outcomes) => outcomes
  .filter(o => !o.rejected)
  .map(o => /** @type {{ value: unknown }} */ (o.value).value)
  .filter(v => v !== undefined);

/**
 * A hand-written cursor paginator shared by every item: reads its cursor,
 * awaits, then advances — correct under for-await, which never overlaps
 * next() calls, but re-serves a page when two calls are in flight at once.
 * Timer-free: the await between the cursor read and its advance is a few
 * microtasks, enough for an overlapping call to read the same cursor.
 *
 * @param {number} pages
 * @param {number} [ticks] microtasks between the cursor read and its advance
 * @returns {{ iterator: AsyncIterableIterator<number>, stats: { calls: number, live: number, maxLive: number, returns: number } }}
 */
const sharedPaginator = (pages, ticks = 3) => {
  const stats = { calls: 0, live: 0, maxLive: 0, returns: 0 };
  let cursor = 0;
  /** @type {AsyncIterableIterator<number>} */
  const iterator = {
    [Symbol.asyncIterator] () { return iterator; },
    async next () {
      stats.calls += 1;
      stats.live += 1;
      stats.maxLive = Math.max(stats.maxLive, stats.live);
      const page = cursor;
      for (let tick = 0; tick < ticks; tick++) await Promise.resolve();
      stats.live -= 1;
      if (page >= pages) return { done: true, value: undefined };
      cursor = page + 1;
      return { done: false, value: page };
    },
    async return () {
      stats.returns += 1;
      return { done: true, value: undefined };
    },
  };
  return { iterator, stats };
};

/**
 * The reference: the same items drained by nested for-await.
 *
 * @param {number} items
 * @param {number} pages
 * @returns {Promise<{ stats: { calls: number, returns: number }, values: number[] }>}
 */
const nativeReference = async (items, pages) => {
  const { iterator, stats } = sharedPaginator(pages);
  /** @type {number[]} */
  const values = [];
  for (let item = 0; item < items; item++) {
    for await (const value of iterator) values.push(value);
  }
  return { stats, values };
};

/**
 * Builds an eager iterator over [0, 1] where item 0's generator is slow (keeps
 * the head occupied) and item 1's is unbounded, counting its steps. The callback
 * is an async generator *function* so both items actually fan out (an async arrow
 * returning a generator would be delivered as a plain value and never stepped).
 *
 * @param {import('sinon').SinonSpy} stepSpy
 * @param {number} [lookahead]
 * @returns {import('../index.js').BufferedAsyncIterableIterator<string>}
 */
function unboundedNonHeadIterator (stepSpy, lookahead) {
  /**
   * @param {number} item
   * @returns {AsyncGenerator<string>}
   */
  async function * callback (item) {
    if (item === 0) {
      await promisableTimeout(1000);
      yield 'head';
      return;
    }
    // Non-head lane: unbounded — bounded to `lookahead` steps while not head.
    while (true) {
      stepSpy();
      yield 'x';
      await promisableTimeout(1);
    }
  }

  return bufferedAsyncMap([0, 1], callback, { bufferSize: 6, mode: 'eagerly-ordered', ...(lookahead === undefined ? {} : { lookahead }) });
}

// ─────────────────────────────────────────────────────────────────────────
// `mode: 'eagerly-ordered'` — concurrent callback dispatch with in-order delivery
// (contract in ADVANCED.md, "Ordered mode"). The first block covers option
// handling; the second exercises delivery/concurrency/backpressure/abort/error.
// ─────────────────────────────────────────────────────────────────────────

describe("bufferedAsyncMap() mode: 'eagerly-ordered'", () => {
  describe('option handling', () => {
    it("accepts mode: 'eagerly-ordered' at construction", () => {
      (() => bufferedAsyncMap([1, 2, 3], async (item) => item, { mode: 'eagerly-ordered' })).should.not.throw();
    });

    it("accepts mode: 'eagerly-ordered' for mergeIterables", () => {
      (() => mergeIterables([[1, 2, 3]], { mode: 'eagerly-ordered' })).should.not.throw();
    });

    it("accepts a positive-integer lookahead with mode: 'eagerly-ordered'", () => {
      (() => bufferedAsyncMap([1, 2, 3], async (item) => item, { mode: 'eagerly-ordered', lookahead: 3 })).should.not.throw();
    });

    it('rejects a non-positive-integer lookahead', () => {
      for (const bad of [0, -1, 1.5, /** @type {*} */ ('x')]) {
        (() => bufferedAsyncMap([1, 2, 3], async (item) => item, { mode: 'eagerly-ordered', lookahead: bad }))
          .should.throw(TypeError, 'Expected lookahead to be a positive integer');
      }
    });

    it("rejects lookahead unless mode is 'eagerly-ordered'", () => {
      /** @type {Array<{ mode?: 'unordered' | 'ordered', ordered?: boolean }>} */
      const others = [{}, { ordered: true }, { ordered: false }, { mode: 'ordered' }, { mode: 'unordered' }];
      for (const other of others) {
        (() => bufferedAsyncMap([1, 2, 3], async (item) => item, /** @type {*} */ ({ ...other, lookahead: 2 })))
          .should.throw(TypeError, "Expected lookahead to be used only with mode: 'eagerly-ordered'");
      }
    });

    it('treats an explicit undefined lookahead as omitted in every mode', () => {
      for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
        (() => bufferedAsyncMap([1], async (item) => item, { mode, lookahead: undefined })).should.not.throw();
      }
    });
  });

  describe('behaviour', () => {
    const count = 6;

    /** @type {import('sinon').SinonFakeTimers} */
    let clock;

    beforeEach(() => {
      clock = sinon.useFakeTimers();
    });

    afterEach(() => {
      sinon.restore();
    });

    /**
     * Drains a generator workload whose per-item work happens before the first
     * yield, returning the collected values plus the run's DURATION. Duration,
     * not a completion timestamp: two sequential runs share one fake clock, so
     * comparing absolute Date.now() values is vacuously true for whichever run
     * happens second — a regression to full serialisation passed unnoticed.
     *
     * @param {'eagerly-ordered'|'ordered'} mode
     * @returns {Promise<[number[], number]>}
     */
    const runGeneratorWorkload = (mode) => (async () => {
      const start = Date.now();
      /** @type {number[]} */
      const out = [];
      for await (const value of bufferedAsyncMap(yieldValuesOverTime(count, () => 1), async function * (item) {
        await promisableTimeout(50); // work before the first yield
        yield item;
      }, { bufferSize: 6, mode })) {
        out.push(value);
      }
      /** @type {[number[], number]} */
      const result = [out, Date.now() - start];
      return result;
    })();

    it('runs async-generator callbacks concurrently (maxInFlight === bufferSize)', async () => {
      const source = yieldValuesOverTime(count, () => 1);

      let inFlight = 0;
      let maxInFlight = 0;

      // Unlike mode: 'ordered' (which serialises generator bodies — maxInFlight
      // stays 1), eager steps every lane toward its first yield concurrently.
      const flow = (async () => {
        /** @type {number[]} */
        const out = [];
        for await (const value of bufferedAsyncMap(source, async function * (item) {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await promisableTimeout(50);
          yield item;
          inFlight--;
        }, { bufferSize: 6, mode: 'eagerly-ordered' })) {
          out.push(value);
        }
        return out;
      })();

      await clock.runAllAsync();
      const out = await flow;

      out.should.deep.equal([0, 1, 2, 3, 4, 5]); // in-order delivery
      maxInFlight.should.equal(6);               // concurrent dispatch
    });

    it('delivers in strict source order despite out-of-order completion', async () => {
      // Item 0 is much slower than the rest; eager must still yield 0..5 in order.
      const flow = (async () => {
        /** @type {number[]} */
        const out = [];
        for await (const value of bufferedAsyncMap(yieldValuesOverTime(count, () => 1), async (item) => {
          await promisableTimeout(item === 0 ? 500 : 10);
          return item;
        }, { bufferSize: 6, mode: 'eagerly-ordered' })) {
          out.push(value);
        }
        return out;
      })();

      await clock.runAllAsync();
      const out = await flow;
      out.should.deep.equal([0, 1, 2, 3, 4, 5]);
    });

    it("completes faster than mode: 'ordered' for the same generator workload", async () => {
      const eagerFlow = runGeneratorWorkload('eagerly-ordered');
      await clock.runAllAsync();
      const [eagerOut, eagerDuration] = await eagerFlow;

      const orderedFlow = runGeneratorWorkload('ordered');
      await clock.runAllAsync();
      const [orderedOut, orderedDuration] = await orderedFlow;

      eagerOut.should.deep.equal(orderedOut);            // identical observable order
      eagerDuration.should.be.lessThan(orderedDuration); // eager overlaps the pre-yield work
    });

    it('bounds look-ahead: an unbounded non-head generator is stepped at most once ahead (default lookahead 1)', async () => {
      const stepSpy = sinon.spy();
      const iterator = unboundedNonHeadIterator(stepSpy);

      const flow = (async () => {
        await iterator.next();
      })();

      // Advance, but not enough for the head to finish.
      await clock.tickAsync(500);
      stepSpy.callCount.should.equal(1);

      await clock.runAllAsync();
      await flow;
      await iterator.return?.();
    });

    it('respects a custom lookahead: a non-head generator buffers exactly lookahead values ahead', async () => {
      const stepSpy = sinon.spy();
      const iterator = unboundedNonHeadIterator(stepSpy, 3);

      const flow = (async () => {
        await iterator.next();
      })();

      // While the head is still occupied, the non-head lane fills to lookahead
      // (3) and then parks — proving the knob raises the bound but stays bounded.
      await clock.tickAsync(500);
      stepSpy.callCount.should.equal(3);

      await clock.runAllAsync();
      await flow;
      await iterator.return?.();
    });

    it('runs cleanup (finally) for every live lane on early return', async () => {
      /** @type {number[]} */
      const cleaned = [];

      const iterator = bufferedAsyncMap(yieldValuesOverTime(count, () => 1), async function * (item) {
        try {
          await promisableTimeout(100);
          yield item;
        } finally {
          cleaned.push(item);
        }
      }, { bufferSize: 6, mode: 'eagerly-ordered' });

      const flow = (async () => {
        await iterator.next();      // pull one value
        await iterator.return?.();  // close early while later lanes are in flight
      })();

      await clock.runAllAsync();
      await flow;

      // Every lane that was admitted ran its finally exactly once.
      cleaned.should.have.members([0, 1, 2, 3, 4, 5]);
    });

    it('walks long phantom- and done-lane chains without growing the stack', async function () {
      // 20000 lanes: a median of ~1.2 s, past mocha's 2 s default under load.
      this.timeout(10_000);
      // Regression: nextValueEager used to self-recurse per settled head lane —
      // a large bufferSize over an exhausted source (all-phantom heads), or
      // empty-generator callbacks (all-done heads), overflowed the stack at
      // bufferSize ≈6000 (the fillQueue bug class, on the consumer side).
      const emptySource = bufferedAsyncMap([], async (/** @type {number} */ x) => x, { bufferSize: 10_000, mode: 'eagerly-ordered' });
      const emptyFlow = (async () => emptySource.next())();
      await clock.runAllAsync();
      const emptyResult = await emptyFlow;
      emptyResult.should.deep.equal({ done: true, value: undefined });

      const items = Array.from({ length: 10_000 }, (_, i) => i);
      const doneLanes = bufferedAsyncMap(items, async function * () {}, { bufferSize: 10_000, mode: 'eagerly-ordered' });
      const doneFlow = (async () => doneLanes.next())();
      await clock.runAllAsync();
      const doneResult = await doneFlow;
      doneResult.should.deep.equal({ done: true, value: undefined });
    });

    it('stops stepping lanes after a captured error — only already-started work drains', async () => {
      // fillQueue never pulls again after a fail-eventually capture, so
      // mode: 'ordered' cuts a generator off mid-stream; eager must apply the
      // same stop. Item 0 errors immediately (captured at the head); item 1's
      // generator had exactly one step in flight at capture — that value
      // drains, and nothing further is ever stepped. Pre-fix the lane was
      // pumped to exhaustion, delivering values mode: 'ordered' never would.
      const boom = new Error('boom');
      /** @type {number[]} */
      const finalized = [];

      const iterator = bufferedAsyncMap([0, 1], async function * (item) {
        if (item === 0) throw boom;
        try {
          await promisableTimeout(30);
          yield 'g1';
          await promisableTimeout(30);
          yield 'g2';
          await promisableTimeout(30);
          yield 'g3';
        } finally {
          finalized.push(item);
        }
      }, { bufferSize: 6, mode: 'eagerly-ordered', errors: 'fail-eventually' });

      const flow = collectNextOutcomes(iterator, 4);
      await clock.runAllAsync();
      const outcomes = await flow;

      deliveredValues(outcomes).should.deep.equal(['g1']); // in-flight step only
      const rejection = outcomes.find(o => o.rejected);
      unwrapCapturedError(rejection?.value).should.equal(boom);
      // Forfeiting the lane's remaining values must NOT forfeit its cleanup:
      // the live iterator is handed to pendingCloses, so its finally runs.
      finalized.should.deep.equal([1]);
    });

    it('starts no new lane steps once an external abort is pending', async () => {
      // Regression: pumpLane gated on isDone but not abortReason — between an
      // external abort and its delivery on the next pull, refill chains kept
      // issuing fresh sub-iterator next() calls until buffers hit lookahead.
      // fillQueue never starts work after a pending abort; neither may lanes.
      const ac = new AbortController();
      const reason = new Error('stop');
      let aborted = false;
      let pullsAfterAbort = 0;

      const iterator = bufferedAsyncMap([0], () => /** @type {*} */ ({
        [Symbol.asyncIterator]: () => ({
          async next () {
            if (aborted) pullsAfterAbort++;
            await promisableTimeout(15);
            return { done: false, value: 'x' };
          },
          'return': async () => ({ done: true, value: undefined }),
        }),
      }), { bufferSize: 1, mode: 'eagerly-ordered', lookahead: 5, signal: ac.signal });

      await clock.tickAsync(5); // first lane step in flight
      aborted = true;           // set BEFORE the abort: listeners run synchronously
      ac.abort(reason);

      await clock.tickAsync(100); // in-flight step lands; refill must refuse

      pullsAfterAbort.should.equal(0);

      const outcomes = collectNextOutcomes(iterator, 2);
      await clock.runAllAsync();
      expectSingleRejectionThenDone(await outcomes, reason);
    });

    it('does not pull a sub-iterator again once the consumer has closed (lookahead > 1)', async () => {
      // Regression: with lookahead > 1, a lane step resolving after return()
      // re-entered pumpLane, which kept refilling toward the lookahead bound —
      // calling next() on a sub-iterator cleanup had already .return()ed.
      let nextCallsAfterClose = 0;
      let closed = false;

      const iterator = bufferedAsyncMap([0], () => /** @type {*} */ ({
        [Symbol.asyncIterator]: () => ({
          async next () {
            if (closed) nextCallsAfterClose++;
            await promisableTimeout(20);
            return { done: false, value: 'x' };
          },
          'return': async () => ({ done: true, value: undefined }),
        }),
      }), { bufferSize: 1, mode: 'eagerly-ordered', lookahead: 2 });

      await clock.tickAsync(5); // dispatch done; first sub next() in flight

      // Set BEFORE the close: return() closes synchronously, and the whole
      // cleanup window — exactly the re-pump window under test — must count.
      closed = true;
      const flow = (async () => {
        await iterator.return?.(); // close while that step is pending
      })();
      await clock.runAllAsync();
      await flow;

      nextCallsAfterClose.should.equal(0);
    });

    it('does not strand a sub-iterator whose source pull lands after close', async () => {
      /** @type {number[]} */
      const started = [];
      /** @type {number[]} */
      const finalized = [];

      // A slow source keeps pulls in flight past the close, so their dispatch
      // handlers run after doCleanup has already emptied `lanes`. Anything
      // spawned there is unreachable by cleanup — it must not be spawned.
      const iterator = bufferedAsyncMap(yieldValuesOverTime(3, () => 30), async function * (item) {
        started.push(item);
        try {
          await promisableTimeout(10);
          yield item;
        } finally {
          finalized.push(item);
        }
      }, { bufferSize: 3, mode: 'eagerly-ordered' });

      const flow = (async () => {
        await iterator.next();
        await iterator.return?.();
      })();

      await clock.runAllAsync();
      await flow;

      finalized.should.have.members(started); // every started generator ran its finally
    });

    for (const closer of /** @type {const} */ (['return()', 'an undelivered abort'])) {
      it(`does not materialise a sub-iterator from a callback settling after ${closer}`, async () => {
        const materialise = sinon.stub().returns({
          next: async () => ({ done: false, value: 'x' }),
        });
        // Async-iterable at dispatch (so it is treated as a sub-iterable) but
        // resolving LATE to a different async iterable — the only shape that
        // leaves a real await gap between dispatch and the sub-iterator existing.
        const hybrid = {
          async * [Symbol.asyncIterator] () { yield 'never-seen'; },
          /** @param {(v: unknown) => void} resolve */
          // eslint-disable-next-line unicorn/no-thenable
          then (resolve) { setTimeout(() => resolve({ [Symbol.asyncIterator]: materialise }), 50); },
        };
        const ac = new AbortController();
        const reason = new Error('stop');

        const iterator = bufferedAsyncMap(['a'], () => hybrid, { bufferSize: 1, mode: 'eagerly-ordered', signal: ac.signal });

        await clock.tickAsync(1); // dispatch happens; the callback result is still pending

        if (closer === 'return()') {
          await iterator.return();
        } else {
          ac.abort(reason); // no pull parked: the abort stays undelivered
        }

        await clock.runAllAsync();

        // Nothing can be delivered any more, so nothing is acquired.
        materialise.callCount.should.equal(0);

        if (closer !== 'return()') {
          expectSingleRejectionThenDone(await collectNextOutcomes(iterator, 2), reason);
        }
      });
    }

    it('returns a non-head lane still holding buffered values on early close (lookahead > 1)', async () => {
      const stepSpy = sinon.spy();
      /** @type {number[]} */
      const cleaned = [];

      // Item 0's slow head keeps item 1 off the delivery head, so item 1 fills
      // its buffer to lookahead (3) and parks. Closing early must still
      // .return() that buffered non-head lane — its finally runs exactly once.
      const iterator = bufferedAsyncMap([0, 1], async function * (item) {
        try {
          if (item === 0) {
            await promisableTimeout(1000);
            yield 'head';
            return;
          }
          while (true) {
            stepSpy();
            yield 'x';
            await promisableTimeout(1);
          }
        } finally {
          cleaned.push(item);
        }
      }, { bufferSize: 6, mode: 'eagerly-ordered', lookahead: 3 });

      await clock.tickAsync(500);        // item 1 fills to lookahead; head still busy
      stepSpy.callCount.should.equal(3); // the non-head lane holds K buffered values

      const flow = (async () => {
        await iterator.return?.();       // close while item 1 holds 3 buffered values
      })();
      await clock.runAllAsync();
      await flow;

      cleaned.should.have.members([0, 1]); // every live lane returned, buffered one included
    });

    it("delivers an external abort in source order like mode: 'ordered' (one rejection, then done)", async () => {
      const ac = new AbortController();
      const reason = new Error('eager-abort');

      const iterator = bufferedAsyncMap(
        yieldValuesOverTime(count, () => 1),
        async (item) => item,
        { bufferSize: 6, mode: 'eagerly-ordered', signal: ac.signal }
      );

      const first = iterator.next();
      await clock.runAllAsync();
      await first; // deliver item 0

      ac.abort(reason);

      // The next pull rejects once with signal.reason (identity preserved, and
      // ahead of the still-buffered lanes); every later pull resolves done —
      // observably identical to mode: 'ordered' (ADVANCED.md, "Ordered mode").
      const outcomes = collectNextOutcomes(iterator, 3);
      await clock.runAllAsync();
      expectSingleRejectionThenDone(await outcomes, reason);
    });

    it('rejects with the abort reason when the source aborts synchronously from inside its own next()', async () => {
      // Regression: the abort fires while the consumer is inside admitLanes'
      // synchronous source pull — after the loop-top abort check but before
      // the per-pull park exists. The construction-time wake listener fires
      // exactly once, and resolving a park that does not exist yet is a
      // no-op, so without the pre-park re-check the consumer parked forever
      // against this never-settling pull instead of delivering the abort.
      const ac = new AbortController();
      const reason = new Error('abort-inside-next');

      let pulls = 0;
      const source = {
        [Symbol.asyncIterator] () { return this; },
        /** @returns {Promise<IteratorResult<number, undefined>>} */
        next () {
          pulls += 1;
          if (pulls === 1) return Promise.resolve(/** @type {IteratorResult<number, undefined>} */ ({ done: false, value: 1 }));
          ac.abort(reason);
          return new Promise(() => {});
        },
        'return': async () => /** @type {IteratorResult<number, undefined>} */ ({ done: true, value: undefined }),
      };

      const iterator = bufferedAsyncMap(source, async (/** @type {number} */ item) => item, { bufferSize: 1, mode: 'eagerly-ordered', signal: ac.signal });

      const first = await iterator.next();
      first.should.deep.equal({ value: 1 });

      // Settled, not merely eventually: the parked next() must have taken the
      // abort once the clock has run out, ahead of a sentinel settled only
      // then (parking past the in-window abort hung here, failing only by
      // the mocha timeout).
      const second = (async () => {
        try {
          return { value: await iterator.next() };
        } catch (err) {
          return { rejectedWith: err };
        }
      })();
      await clock.runAllAsync();
      const STILL_PENDING = Symbol('still pending');
      const settled = await Promise.race([second, Promise.resolve(STILL_PENDING)]);
      chai.expect(settled).to.deep.equal({ rejectedWith: reason });

      const outcomes = collectNextOutcomes(iterator, 2);
      await clock.runAllAsync();
      for (const outcome of await outcomes) chai.expect(outcome).to.deep.equal({ rejected: false, value: { done: true, value: undefined } });
    });

    it('fans out a callable callback result carrying Symbol.asyncIterator', async () => {
      // The eager dispatch gate shares isAsyncIterable with the non-eager path,
      // so a callable async-iterable fans out here too rather than being
      // delivered as a plain value (for-await parity).
      const flow = (async () => {
        /** @type {*[]} */
        const collected = [];
        for await (const value of bufferedAsyncMap(['x'], () => callableAsyncIterable, { mode: 'eagerly-ordered' })) {
          collected.push(value);
        }
        return collected;
      })();

      await clock.runAllAsync();
      const collected = await flow;
      collected.should.deep.equal(['a', 'b']);
    });

    // The same race under the two committing error modes, side by side: one
    // lane fails first in source order, a later one fails first in time.
    describe('which error wins', () => {
      const earlyBySource = new Error('item 1 (earliest source order to fail)');
      const earlyByClock = new Error('item 3 (fails first in wall-clock)');

      /**
       * @param {'fail-fast' | 'fail-in-order'} errors
       * @returns {import('../index.js').BufferedAsyncIterableIterator<number>}
       */
      const raceTwoFailures = (errors) => bufferedAsyncMap([0, 1, 2, 3], async (item) => {
        if (item === 1) {
          await promisableTimeout(500);
          throw earlyBySource;
        }
        if (item === 3) {
          await promisableTimeout(10); // fails first chronologically
          throw earlyByClock;
        }
        await promisableTimeout(50);
        return item;
      }, { bufferSize: 6, mode: 'eagerly-ordered', errors });

      it('fail-in-order surfaces the source-order-earliest error, not the chronologically-first', async () => {
        const flow = collectNextOutcomes(raceTwoFailures('fail-in-order'), 6);
        await clock.runAllAsync();
        const outcomes = await flow;

        // Item 0 delivers, then the source-order-earliest failure (item 1) owns
        // the single rejection — item 3's earlier-in-time throw does not pre-empt.
        expectSingleRejectionThenDone(outcomes.slice(1), earlyBySource);
      });

      it('fail-fast surfaces the chronologically-first error, not the source-order-earliest', async () => {
        const flow = collectNextOutcomes(raceTwoFailures('fail-fast'), 6);
        await clock.runAllAsync();
        const outcomes = await flow;

        // Item 3 fails at t=10, before item 0's value (t=50) was ever
        // pulled: it owns the single rejection and nothing is delivered.
        expectSingleRejectionThenDone(outcomes, earlyByClock);
      });
    });

    it('fail-eventually aggregates lane errors in source order', async () => {
      const errA = new Error('item 1');
      const errB = new Error('item 3');

      const iterator = bufferedAsyncMap([0, 1, 2, 3], async (item) => {
        await promisableTimeout(item === 3 ? 10 : 100); // item 3 fails first in time
        if (item === 1) throw errA;
        if (item === 3) throw errB;
        return item;
      }, { bufferSize: 6, mode: 'eagerly-ordered', errors: 'fail-eventually' });

      const flow = collectNextOutcomes(iterator, 6);
      await clock.runAllAsync();
      const outcomes = await flow;

      const rejection = outcomes.find(o => o.rejected);
      const aggregate = /** @type {AggregateError} */ (rejection?.value);
      aggregate.should.be.an.instanceOf(AggregateError);
      // Captured in source order (item 1 before item 3), regardless of timing.
      aggregate.errors.should.deep.equal([errA, errB]);
      unwrapCapturedError(aggregate).should.equal(errA);
    });
  });

  describe('error & malformed-result handling', () => {
    /** @type {import('sinon').SinonFakeTimers} */
    let clock;

    beforeEach(() => {
      clock = sinon.useFakeTimers();
    });

    afterEach(() => {
      sinon.restore();
    });

    it("delivers a generator's buffered values first, then surfaces its mid-stream error", async () => {
      const boom = new Error('mid-stream');

      const iterator = bufferedAsyncMap([0, 1], async function * (item) {
        if (item === 0) {
          yield 'a';
          yield 'b';
          throw boom; // rejects a later .next() on this sub-iterator
        }
        yield 'c';
      }, { bufferSize: 6, mode: 'eagerly-ordered' });

      const flow = collectNextOutcomes(iterator, 6);
      await clock.runAllAsync();
      const outcomes = await flow;

      // item 0's yields in source order, then item 1's, then the drained error.
      deliveredValues(outcomes).should.deep.equal(['a', 'b', 'c']);
      const rejection = outcomes.find(o => o.rejected);
      unwrapCapturedError(rejection?.value).should.equal(boom);
    });

    it('surfaces a malformed async-iterable returned by the callback as a stream error', async () => {
      const iterator = bufferedAsyncMap([0], () => /** @type {*} */ ({
        [Symbol.asyncIterator]: () => 42, // method returns a non-object
      }), { bufferSize: 6, mode: 'eagerly-ordered' });

      const flow = collectNextOutcomes(iterator, 2);
      await clock.runAllAsync();
      const outcomes = await flow;

      outcomes.some(o => o.rejected).should.equal(true);
      const rejection = outcomes.find(o => o.rejected);
      (unwrapCapturedError(rejection?.value) instanceof TypeError).should.equal(true);
    });

    it('surfaces a malformed sub-iterator result and still .return()s the iterator on cleanup', async () => {
      const returnSpy = sinon.spy();

      const iterator = bufferedAsyncMap([0], () => /** @type {*} */ ({
        [Symbol.asyncIterator]: () => ({
          next: async () => 42, // non-object result
          'return': returnSpy,
        }),
      }), { bufferSize: 6, mode: 'eagerly-ordered' });

      const flow = collectNextOutcomes(iterator, 2);
      await clock.runAllAsync();
      const outcomes = await flow;

      outcomes.some(o => o.rejected).should.equal(true);
      returnSpy.callCount.should.equal(1); // malformed sub-iterators are still returned
    });

    it('surfaces a hostile getter on a sub-iterator result as a stream error', async () => {
      const iterator = bufferedAsyncMap([0], () => /** @type {*} */ ({
        [Symbol.asyncIterator]: () => ({
          next: async () => ({ get done () { throw new Error('hostile'); } }),
        }),
      }), { bufferSize: 6, mode: 'eagerly-ordered' });

      const flow = collectNextOutcomes(iterator, 2);
      await clock.runAllAsync();
      const outcomes = await flow;

      outcomes.some(o => o.rejected).should.equal(true);
    });

    it('surfaces a source next() rejection through the error mode', async () => {
      const boom = new Error('source boom');
      const { asyncIterable, asyncIterator } = stubAsyncIterator();
      asyncIterator.next.rejects(boom);
      asyncIterator.return.resolves({ done: true, value: undefined });

      const iterator = bufferedAsyncMap(asyncIterable, async (x) => x, { bufferSize: 1, mode: 'eagerly-ordered' });

      const flow = collectNextOutcomes(iterator, 2);
      await clock.runAllAsync();
      const outcomes = await flow;

      outcomes.some(o => o.rejected).should.equal(true);
      const rejection = outcomes.find(o => o.rejected);
      unwrapCapturedError(rejection?.value).should.equal(boom);
    });

    it('surfaces a malformed source result and .return()s the source on cleanup', async () => {
      const { asyncIterable, asyncIterator } = stubAsyncIterator();
      asyncIterator.next.resolves(42); // non-object result
      asyncIterator.return.resolves({ done: true, value: undefined });

      const iterator = bufferedAsyncMap(asyncIterable, async (x) => x, { bufferSize: 1, mode: 'eagerly-ordered' });

      const flow = collectNextOutcomes(iterator, 2);
      await clock.runAllAsync();
      const outcomes = await flow;

      outcomes.some(o => o.rejected).should.equal(true);
      asyncIterator.return.callCount.should.equal(1);
    });
  });

  describe('one iterator returned for several items', () => {
    for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
      for (const [items, bufferSize] of /** @type {const} */ ([[2, 6], [3, 6], [5, 64]])) {
        it(`steps it one next() at a time, as nested for-await does (mode: ${mode}, ${items} items, bufferSize ${bufferSize})`, async () => {
          const reference = await nativeReference(items, 4);
          const { iterator, stats } = sharedPaginator(4);

          /** @type {number[]} */
          const values = [];
          for await (const value of bufferedAsyncMap(Array.from({ length: items }, (_, item) => item), () => iterator, { bufferSize, mode })) {
            values.push(value);
          }

          stats.maxLive.should.equal(1);
          stats.calls.should.equal(reference.stats.calls);
          stats.returns.should.equal(reference.stats.returns);
          if (mode !== 'unordered') {
            values.should.deep.equal(reference.values);
          } else {
            values.toSorted().should.deep.equal(reference.values);
          }
        });
      }

      // [items, pages, ticks per step, ticks between callbacks]: steps
      // slower than the callbacks are staggered, so an earlier item acquires
      // the iterator while a later item's step is in flight — that step's
      // result being the end when there are no pages — or faster, so the
      // later item has already parked on a buffered page.
      for (const [items, pages, ticks, stagger] of /** @type {const} */ ([[3, 4, 20, 4], [2, 0, 20, 4], [3, 0, 20, 4], [3, 4, 3, 16]])) {
        it(`steps it one next() at a time when a later item's callback settles first (mode: ${mode}, ${items} items, ${pages} pages, ${ticks} ticks per step, ${stagger} between callbacks)`, async () => {
          const reference = await nativeReference(items, pages);
          const { iterator, stats } = sharedPaginator(pages, ticks);

          /** @type {number[]} */
          const values = [];
          // Item 0's callback settles last, so a later item already steps the
          // shared iterator when item 0 acquires it. A thenable hybrid: async
          // iterable at dispatch (so it fans out), settling late to the shared
          // iterator (an async function returning it would be plain data).
          const callback = (/** @type {number} */ item) => {
            const hybrid = {
              [Symbol.asyncIterator] () { return iterator; },
              /** @param {(value: AsyncIterable<number>) => void} resolve */
              // eslint-disable-next-line unicorn/no-thenable
              async then (resolve) {
                for (let tick = 0; tick < (items - item) * stagger; tick++) await Promise.resolve();
                resolve({ [Symbol.asyncIterator] () { return iterator; } });
              },
            };
            return /** @type {AsyncIterable<number>} */ (hybrid);
          };
          for await (const value of bufferedAsyncMap(Array.from({ length: items }, (_, item) => item), callback, { bufferSize: 6, mode })) {
            values.push(value);
          }

          stats.maxLive.should.equal(1);
          stats.calls.should.equal(reference.stats.calls);
          // Which item delivers which page depends on settlement order; each
          // page is delivered exactly once.
          values.toSorted().should.deep.equal(reference.values);
        });
      }

      it(`closes it exactly once when the stream closes mid-way (mode: ${mode})`, async () => {
        const { iterator, stats } = sharedPaginator(10);

        const mapped = bufferedAsyncMap([0, 1, 2], () => iterator, { bufferSize: 6, mode });
        const first = await mapped.next();
        first.done?.should.equal(false);
        await mapped.return();

        stats.maxLive.should.equal(1);
        stats.returns.should.equal(1);
      });
    }
  });

  describe('re-entrancy', () => {
    it('keeps one step in flight when a background lane step re-enters next()', async () => {
      /** @type {import('../index.js').BufferedAsyncIterableIterator<number>} */
      // eslint-disable-next-line prefer-const -- assigned after the sub-iterator closure that re-enters it
      let iterator;
      /** @type {Array<Promise<IteratorResult<number, undefined>>>} */
      const reentered = [];
      let calls = 0;
      let live = 0;
      let maxLive = 0;
      let i = 0;

      /** @type {AsyncIterableIterator<number>} */
      const sub = {
        [Symbol.asyncIterator] () { return this; },
        async next () {
          calls += 1;
          live += 1;
          maxLive = Math.max(maxLive, live);
          // Second step: started by the lane's own background refill, before any pull.
          if (calls === 2) reentered.push(iterator.next(), iterator.next());
          const value = i++;
          await Promise.resolve();
          live -= 1;
          return value < 5 ? { done: false, value } : { done: true, value: undefined };
        },
      };

      iterator = bufferedAsyncMap([0], () => sub, { bufferSize: 1, lookahead: 2, mode: 'eagerly-ordered' });

      for (let tick = 0; tick < 20; tick++) await Promise.resolve();

      const rest = await Promise.all(reentered);
      rest.should.deep.equal([{ value: 0 }, { value: 1 }]);
      maxLive.should.equal(1);

      await iterator.return();
    });

    it('queues a next() re-entered from a lane step during the very first pull', async () => {
      /** @type {import('../index.js').BufferedAsyncIterableIterator<number>} */
      // eslint-disable-next-line prefer-const -- assigned after the sub-iterator closure that re-enters it
      let iterator;
      /** @type {Array<Promise<IteratorResult<number, undefined>>>} */
      const reentered = [];
      let calls = 0;
      let live = 0;
      let maxLive = 0;
      let i = 0;

      /** @type {AsyncIterableIterator<number>} */
      const sub = {
        [Symbol.asyncIterator] () { return this; },
        async next () {
          calls += 1;
          live += 1;
          maxLive = Math.max(maxLive, live);
          // Third step: the one the first pull starts (two fill the lookahead).
          if (calls === 3) reentered.push(iterator.next(), iterator.next());
          const value = i++;
          await Promise.resolve();
          live -= 1;
          return value < 5 ? { done: false, value } : { done: true, value: undefined };
        },
      };

      iterator = bufferedAsyncMap([0], () => sub, { bufferSize: 1, lookahead: 2, mode: 'eagerly-ordered' });

      // Let the head lane buffer its lookahead before the first pull.
      for (let tick = 0; tick < 20; tick++) await Promise.resolve();
      calls.should.equal(2);

      // Request order is delivery order: the outer pull was requested first.
      const first = await iterator.next();
      const rest = await Promise.all(reentered);
      first.should.deep.equal({ value: 0 });
      rest.should.deep.equal([{ value: 1 }, { value: 2 }]);
      maxLive.should.equal(1);

      await iterator.return();
    });

    it('keeps one consumer when a next() re-entered during the first pull is followed by a caller next(), so return() wakes it', async () => {
      /** @type {import('../index.js').BufferedAsyncIterableIterator<number>} */
      // eslint-disable-next-line prefer-const -- assigned after the sub-iterator closure that re-enters it
      let iterator;
      /** @type {Array<Promise<IteratorResult<number, undefined>>>} */
      const reentered = [];
      let calls = 0;

      /** @type {AsyncIterableIterator<number>} */
      const sub = {
        [Symbol.asyncIterator] () { return this; },
        next () {
          calls += 1;
          // Third step: the one the first pull starts (two fill the
          // lookahead). It never settles, so the later pulls park.
          if (calls === 3) {
            reentered.push(iterator.next(), iterator.next());
            return new Promise(() => {});
          }
          return Promise.resolve({ done: false, value: calls - 1 });
        },
      };

      iterator = bufferedAsyncMap([0], () => sub, { bufferSize: 1, lookahead: 2, mode: 'eagerly-ordered' });

      for (let tick = 0; tick < 20; tick++) await Promise.resolve();
      calls.should.equal(2);

      const first = iterator.next(); // re-enters next() twice, synchronously
      reentered.length.should.equal(2);
      const fourth = iterator.next(); // requested after the re-entered pulls

      const pulls = [first, ...reentered, fourth];
      /** @type {Array<IteratorResult<number, undefined> | 'pending'>} */
      const outcomes = pulls.map(() => 'pending');
      for (const [index, pull] of pulls.entries()) {
        // eslint-disable-next-line promise/catch-or-return, promise/prefer-await-to-then, promise/always-return -- records settlement without awaiting it
        pull.then(result => { outcomes[index] = result; });
      }

      for (let tick = 0; tick < 20; tick++) await Promise.resolve();
      // One consumer is parked on the stalled step, the last request queued
      // behind it: a single park for return() to wake.
      await iterator.return();
      for (let tick = 0; tick < 20; tick++) await Promise.resolve();

      outcomes.should.deep.equal([
        { value: 0 },
        { value: 1 },
        { done: true, value: undefined },
        { done: true, value: undefined },
      ]);
    });
  });
});
