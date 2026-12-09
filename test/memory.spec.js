// eslint-disable-next-line n/no-unsupported-features/node-builtins -- a test-only promise counter; createHook is stable enough in every supported Node line
import { createHook } from 'node:async_hooks';

import chai from 'chai';

import {
  bufferedAsyncMap,
} from '../index.js';

chai.should();

/** @returns {AsyncGenerator<number>} */
async function * endlessSource () {
  for (let i = 0; ; i++) {
    yield i;
  }
}

/**
 * Drives an iterator hard and asserts per-pull heap growth stays flat — the
 * per-pull-park invariant. Before the fix, racing a single long-lived promise
 * every pull left a PromiseReaction on it per item (~530 bytes/item — ~10 MB
 * over 20k items). The cap leaves a wide margin for unrelated allocation noise.
 *
 * @param {import('../index.js').BufferedAsyncIterableIterator<number>} iterator
 * @param {() => void} gc
 * @returns {Promise<void>}
 */
async function assertNoPerPullRetention (iterator, gc) {
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      gc();
      await new Promise(resolve => { setImmediate(resolve); });
    }
  };

  // Warm up, then take a heap baseline once allocation has stabilised.
  for (let i = 0; i < 2000; i++) {
    await iterator.next();
  }
  await settle();
  const baseline = process.memoryUsage().heapUsed;

  const items = 20000;
  for (let i = 0; i < items; i++) {
    await iterator.next();
  }
  await settle();
  const growth = process.memoryUsage().heapUsed - baseline;

  await iterator.return();

  growth.should.be.below(3 * 1024 * 1024);
}

// ─── Collectability helpers (see the "collectability" block below) ───────

/**
 * @typedef {{ items: number, subs: number, values: number }} LiveCounts
 */

/**
 * @typedef Tracker
 * @property {(count: number, slow?: boolean) => AsyncGenerator<{ id: number }>} source a `slow` source waits a macrotask turn before each item
 * @property {<V extends object>(id: number, sub: V) => V} sub
 * @property {(id: number) => { id: number }} value
 * @property {(include?: (id: number) => boolean) => LiveCounts} live
 * @property {() => LiveCounts} counts
 */

/**
 * @param {() => void} gc
 * @returns {Promise<void>}
 */
const settleGc = async (gc) => {
  for (let i = 0; i < 3; i++) {
    gc();
    await new Promise(resolve => { setImmediate(resolve); });
  }
};

/** @returns {Promise<void>} */
const macrotask = () => new Promise(resolve => { setImmediate(resolve); });

/**
 * @param {Array<{ id: number, ref: WeakRef<object> }>} list
 * @param {(id: number) => boolean} [include]
 * @returns {number}
 */
const liveIn = (list, include = () => true) => list.filter(entry => include(entry.id) && entry.ref.deref() !== undefined).length;

/**
 * Tracks WeakRefs to every source item, sub-iterator and yielded value a
 * case creates. Refs are created here, so no test frame holds a target.
 *
 * @returns {Tracker}
 */
const createTracker = () => {
  /** @type {Array<{ id: number, ref: WeakRef<object> }>} */
  const items = [];
  /** @type {Array<{ id: number, ref: WeakRef<object> }>} */
  const subs = [];
  /** @type {Array<{ id: number, ref: WeakRef<object> }>} */
  const values = [];

  return {
    /**
     * @param {number} count
     * @param {boolean} [slow]
     * @returns {AsyncGenerator<{ id: number }>}
     */
    async * source (count, slow = false) {
      for (let id = 0; id < count; id++) {
        if (slow) await macrotask();
        const item = { id };
        items.push({ id, ref: new WeakRef(item) });
        yield item;
      }
    },
    /**
     * @template {object} V
     * @param {number} id
     * @param {V} sub
     * @returns {V}
     */
    sub (id, sub) {
      subs.push({ id, ref: new WeakRef(sub) });
      return sub;
    },
    /**
     * @param {number} id
     * @returns {{ id: number }}
     */
    value (id) {
      const value = { id };
      values.push({ id, ref: new WeakRef(value) });
      return value;
    },
    /**
     * @param {(id: number) => boolean} [include]
     * @returns {{ items: number, subs: number, values: number }}
     */
    live: (include) => ({ items: liveIn(items, include), subs: liveIn(subs, include), values: liveIn(values, include) }),
    counts: () => ({ items: items.length, subs: subs.length, values: values.length }),
  };
};

/**
 * Pulls `count` values in its own frame, so no caller variable keeps the
 * last one.
 *
 * @param {AsyncIterator<unknown>} iterator
 * @param {number} count
 * @returns {Promise<void>}
 */
const pull = async (iterator, count) => {
  for (let i = 0; i < count; i++) await iterator.next();
};

/**
 * A generator callback whose first step waits a few macrotask turns, so
 * the unordered balancing pick targets it again and queues a chained step
 * behind the pending one.
 *
 * @param {Tracker} tracker
 * @param {number} values
 * @returns {(item: { id: number }) => AsyncGenerator<{ id: number }>}
 */
const slowStartCallback = (tracker, values) => (item) => tracker.sub(item.id, (async function * () {
  await macrotask();
  await macrotask();
  for (let i = 0; i < values; i++) {
    yield tracker.value(item.id);
    await macrotask();
  }
})());

/**
 * An iterable whose first next() ends it after 20 microtask turns, and
 * every later one at once.
 *
 * @returns {AsyncIterableIterator<number>}
 */
const slowFirstDoneIterable = () => {
  let steps = 0;
  return {
    [Symbol.asyncIterator] () { return this; },
    async next () {
      steps += 1;
      if (steps === 1) {
        for (let i = 0; i < 20; i++) await undefined;
      }
      return { done: true, value: undefined };
    },
  };
};

/** @returns {AsyncGenerator<string>} */
async function * runningNeverSeen () {
  yield 'never-seen';
  yield 'never-seen';
}

describe('bufferedAsyncMap() memory', () => {
  it('does not retain memory per pull on a long-lived unordered source', async function () {
    // 22k awaited pulls plus repeated forced GC runs well inside Mocha's 2s
    // default locally (~200ms), but a loaded CI runner has no such margin —
    // and a timeout here would read as a memory regression rather than a slow
    // box. Generous enough to absorb that, tight enough to still catch a hang.
    this.timeout(30_000);

    const { gc } = globalThis;

    if (typeof gc !== 'function') {
      // Needs --expose-gc — wired via .mocharc.json. Skip if run without it.
      this.skip();
      return;
    }

    await assertNoPerPullRetention(bufferedAsyncMap(endlessSource(), async (item) => item), gc);
  });

  it("does not retain memory per pull on a long-lived mode: 'eagerly-ordered' source", async function () {
    this.timeout(30_000); // same 22k-pull budget as the unordered case above

    const { gc } = globalThis;

    if (typeof gc !== 'function') {
      this.skip();
      return;
    }

    // nextValueEager races the same fresh-per-pull park as nextValue, so the
    // retention guarantee must hold for the eager path too.
    await assertNoPerPullRetention(bufferedAsyncMap(endlessSource(), async (item) => item, { mode: 'eagerly-ordered' }), gc);
  });

  it('does not retain memory per pull while one unordered slot stalls', async function () {
    this.timeout(30_000);

    const { gc } = globalThis;

    if (typeof gc !== 'function') {
      this.skip();
      return;
    }

    // Item 0 never settles; everything else flows past it. Nothing may be
    // attached to the stalled slot per pull.
    const iterator = bufferedAsyncMap(
      endlessSource(),
      (item) => item === 0 ? new Promise(() => {}) : Promise.resolve(item)
    );

    await assertNoPerPullRetention(iterator, gc);
  });

  it('drains a 3-item source behind an 8000-slot unordered buffer in bounded time', async function () {
    this.timeout(30_000);

    // 3 items behind 8000 slots. A pull does scan from the head to the
    // earliest settled slot, but here every slot settles at once and the
    // scan stops at the first; quadratic per-pull work over the buffer
    // would take seconds, this takes tens of milliseconds.
    const iterator = bufferedAsyncMap([1, 2, 3], async (item) => item, { bufferSize: 8000 });

    const started = performance.now();
    /** @type {number[]} */
    const values = [];
    for await (const value of iterator) values.push(value);
    const elapsed = performance.now() - started;

    values.should.have.length(3);
    elapsed.should.be.below(1000);
  });

  for (const ordered of /** @type {const} */ ([false, true])) {
    it(`does not retain memory per skipped empty sub-iterator within one pull (ordered: ${ordered})`, async function () {
      this.timeout(30_000);

      const { gc } = globalThis;

      if (typeof gc !== 'function') {
        this.skip();
        return;
      }

      /** @type {() => void} */
      const collect = gc;
      // Large enough that per-item retention (~190 bytes each) dwarfs the
      // one-off heap noise other specs leave in the process.
      const empties = 120_000;
      let baseline = 0;
      let growth = 0;

      async function * source () {
        for (let i = 0; i <= empties; i++) yield i;
      }

      /**
       * The filter idiom: yields nothing for every item but the last.
       *
       * @param {number} item
       * @returns {AsyncGenerator<number>}
       */
      async function * callback (item) {
        if (item === 1000) {
          collect();
          baseline = process.memoryUsage().heapUsed;
        }
        if (item === empties) {
          // Measured while the single pull is still pending — everything it
          // retains per skipped sub-iterator is live here.
          collect();
          growth = process.memoryUsage().heapUsed - baseline;
          yield item;
        }
      }

      const iterator = bufferedAsyncMap(source(), callback, { ordered });

      const first = await iterator.next();
      first.should.deep.equal({ value: empties });
      await iterator.return();

      growth.should.be.below(8 * 1024 * 1024);
    });
  }

  // A counting oracle for the same retention (382f222): the live promises
  // during one pull that skips K empty sub-iterators do not grow with K. A
  // recursive nextValue (each skipped slot chaining one more pending call)
  // left ~4 per skipped iterator. A promise counts as live from init until
  // it resolves or is collected (destroy, after gc), so abandoned parks the
  // ordered race never resolves are not counted.
  for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
    it(`keeps the live promises of one pull flat in the number of skipped empty sub-iterators (mode: ${mode})`, async function () {
      const { gc } = globalThis;

      if (typeof gc !== 'function') {
        this.skip();
        return;
      }

      /** @type {() => void} */
      const collect = gc;

      /**
       * @param {number} empties
       * @returns {Promise<number>} the promises live while the pull waits past them
       */
      const livePromisesPast = async (empties) => {
        const live = new Set();
        const hook = createHook({
          init (id, type) { if (type === 'PROMISE') live.add(id); },
          promiseResolve (id) { live.delete(id); },
          destroy (id) { live.delete(id); },
        });
        /** @type {PromiseWithResolvers<void>} */
        const gate = Promise.withResolvers();
        let reachedLast = false;
        const iterator = bufferedAsyncMap(
          Array.from({ length: empties + 1 }, (_, i) => i),
          (item) => (async function * () {
            if (item === empties) {
              reachedLast = true;
              await gate.promise;
              yield item;
            }
          })(),
          { bufferSize: 4, mode }
        );

        hook.enable();
        let count;
        try {
          const pull = iterator.next();
          const reached = () => reachedLast;
          while (!reached()) await undefined;
          for (let i = 0; i < 200; i++) await undefined;
          for (let i = 0; i < 3; i++) {
            collect();
            await new Promise(resolve => { setImmediate(resolve); });
          }
          count = live.size;
          gate.resolve();
          const { value } = await pull;
          chai.expect(value).to.equal(empties);
        } finally {
          hook.disable();
          gate.resolve();
          await iterator.return();
        }
        return count;
      };

      const few = await livePromisesPast(200);
      const many = await livePromisesPast(800);

      // Flat today (equal counts); the recursion grew it by ~2400.
      (many - few).should.be.below(50);
    });
  }

  it('does not let the slot bookkeeping grow with the item count', async function () {
    this.timeout(30_000);

    const { gc } = globalThis;

    if (typeof gc !== 'function') {
      this.skip();
      return;
    }

    /** @type {() => void} */
    const collect = gc;

    // A large buffer first: it sizes the heap up, so collections get rarer
    // and dead bookkeeping entries would pile up between them.
    const warmup = bufferedAsyncMap([1, 2, 3], async (item) => item, { bufferSize: 20_000 });
    await warmup.next();
    await warmup.return();

    const items = 160_000;
    let baseline = 0;
    let growth = 0;

    async function * source () {
      for (let i = 0; i <= items; i++) yield i;
    }

    /**
     * @param {number} item
     * @returns {AsyncGenerator<number>}
     */
    async function * callback (item) {
      if (item === 1000) {
        collect();
        baseline = process.memoryUsage().heapUsed;
      }
      if (item === items) {
        collect();
        growth = process.memoryUsage().heapUsed - baseline;
        yield item;
      }
    }

    const iterator = bufferedAsyncMap(source(), callback);

    await iterator.next();
    await iterator.return();

    growth.should.be.below(1024 * 1024);
  });

  it('does not keep a record per shared iterable that went dormant, rejoined and became inert', async function () {
    this.timeout(30_000);

    const { gc } = globalThis;

    if (typeof gc !== 'function') {
      this.skip();
      return;
    }

    /** @type {() => void} */
    const collect = gc;

    // Every iterable is handed out twice, by item k and again 4 items
    // later. Its first next() takes 20 microtask turns to end, long enough
    // at bufferSize 3 that the balancing pick chains a second slot onto it;
    // that slot resolves done without a call and leaves its settled step as
    // the record's stale tail, so the record goes dormant. The second
    // hand-out rejoins it (its one slot chains onto the stale tail and calls
    // next() once more), it ends at once, and the record is inert: it must
    // leave the WeakMap although the test keeps every iterable alive. A
    // record that never got its iterator back on rejoin can never delete
    // itself: about 84 bytes per iterable here, against about 2 with the
    // delete (measured). An instrumented build took that dormant -> rejoin
    // -> inert path for all but the last few of the iterables here.
    const iterables = 40_000;
    const lag = 4;
    const warmup = 1000;
    let calls = 0;

    /** @returns {AsyncIterableIterator<number>} */
    const makeIterable = () => {
      let steps = 0;
      return {
        [Symbol.asyncIterator] () { return this; },
        async next () {
          calls += 1;
          steps += 1;
          if (steps === 1) {
            for (let i = 0; i < 20; i++) await undefined;
          }
          return { done: true, value: undefined };
        },
      };
    };

    // Allocated up front and held here, so the growth is the library's own.
    const shared = Array.from({ length: iterables }, makeIterable);
    /** @type {number[]} */
    const items = [];
    for (let k = 0; k < iterables + lag; k++) {
      if (k < iterables) items.push(k);
      if (k >= lag) items.push(k - lag);
    }
    // The last item measures while the single pull is still pending.
    const last = -1;
    items.push(last);

    let baseline = 0;
    let growth = 0;

    const iterator = bufferedAsyncMap(items, (k) => {
      if (k === warmup) {
        collect();
        baseline = process.memoryUsage().heapUsed;
      }
      if (k === last) {
        collect();
        growth = process.memoryUsage().heapUsed - baseline;
        return last;
      }
      return /** @type {AsyncIterableIterator<number>} */ (shared[k]);
    }, { bufferSize: 3 });

    const first = await iterator.next();
    first.should.deep.equal({ value: last });
    await iterator.return();

    // Every iterable was stepped once per hand-out.
    calls.should.equal(2 * iterables);
    shared.should.have.length(iterables);
    (growth / (iterables - warmup)).should.be.below(20);
  });

  it('lets the sub-iterator records go at return() while the caller keeps the closed iterator and its fan-out iterators', async function () {
    this.timeout(30_000);

    const { gc } = globalThis;

    if (typeof gc !== 'function') {
      this.skip();
      return;
    }

    // Each iterable is handed out once, with a plain item after it. Its
    // first next() takes 20 microtask turns to end, long enough at
    // bufferSize 3 that a second slot chains onto it and resolves done
    // without a call: the record keeps that settled step as a stale tail
    // and goes dormant, which it stays while the stream is open (an
    // instrumented build counted all 40000 dormant before the close). A
    // stale tail is a terminal step, never a value: the newest settled step
    // always clears its own tail, so only the record and that step are
    // retained, nothing a WeakRef here could observe. After return()
    // nothing reads a record, so with the caller keeping the closed
    // iterator and every iterable, the records must still go: about 3
    // bytes per iterable remain, against about 205 when cleanup leaves
    // them in the map (measured).
    const iterables = 40_000;

    const shared = Array.from({ length: iterables }, slowFirstDoneIterable);
    const plain = -2;
    const last = -1;
    /** @type {number[]} */
    const items = [];
    for (let k = 0; k < iterables; k++) items.push(k, plain);
    items.push(last);

    await settleGc(gc);
    const baseline = process.memoryUsage().heapUsed;

    const iterator = bufferedAsyncMap(items, (k) => (k < 0 ? k : /** @type {AsyncIterableIterator<number>} */ (shared[k])), { bufferSize: 3 });

    // Every plain item, then the last one.
    await pull(iterator, iterables + 1);
    await iterator.return();
    await settleGc(gc);
    const growth = process.memoryUsage().heapUsed - baseline;

    iterator.should.be.an('object');
    shared.should.have.length(iterables);
    (growth / iterables).should.be.below(40);
  });

  // ─── Retention by collectability ─────────────────────────────────────
  // Each case holds the iterator alive and asserts, through WeakRefs, that
  // the sub-iterators, yielded values and source items it no longer needs
  // are collectable — not that heap growth stays under a threshold.

  describe('collectability', function () {
    // Suite-wide: set in beforeEach it would only time the hook.
    this.timeout(30_000);

    /** @type {() => void} */
    let gc;

    before(function () {
      // Runs only in `npm run test:collectability`, single-threaded. A
      // concurrent optimizing compile job's canonical-handle IdentityMap
      // pins the closure context it specialises on (a strong root), so one
      // slot's chain — its sub-iterator, item and value — stays reachable
      // until the job finalizes: about one run in ten fails with background
      // compilation, at every commit, and never single-threaded. The script
      // passes --forbid-pending, so this skip can never hollow it out.
      // (Mocha forwards `--v8-*` flags only without a node-option config;
      // the script uses --node-option, which execArgv shows.)
      if (!process.execArgv.includes('--single-threaded')) this.skip();
    });

    beforeEach(function () {
      if (typeof globalThis.gc !== 'function') {
        this.skip();
        return;
      }
      gc = globalThis.gc;
    });

    it('lets every sub-iterator, value and item go after return(), chained steps queued', async () => {
      const tracker = createTracker();
      const iterator = bufferedAsyncMap(tracker.source(40, true), slowStartCallback(tracker, 4), { bufferSize: 6 });

      await pull(iterator, 15);
      await iterator.return();
      await settleGc(gc);

      tracker.counts().subs.should.be.above(3);
      // The last delivered result stays reachable through next()'s
      // currentStep chain by design; every other value must be collectable.
      const live = tracker.live();
      live.items.should.equal(0);
      live.subs.should.equal(0);
      live.values.should.be.at.most(1);
      iterator.should.be.an('object');
    });

    it('lets every sub-iterator, value and item go after an abort', async () => {
      const tracker = createTracker();
      const controller = new AbortController();
      const iterator = bufferedAsyncMap(tracker.source(40, true), slowStartCallback(tracker, 4), { bufferSize: 6, signal: controller.signal });

      await pull(iterator, 15);
      controller.abort(new Error('stop'));
      await iterator.next().catch(() => {});
      const after = await iterator.next();
      after.should.deep.equal({ done: true, value: undefined });
      await settleGc(gc);

      tracker.counts().subs.should.be.above(3);
      tracker.live().should.deep.equal({ items: 0, subs: 0, values: 0 });
      iterator.should.be.an('object');
    });

    it('lets delivered sub-iterators and values go while one slot stalls', async () => {
      const tracker = createTracker();
      /** @type {PromiseWithResolvers<void>} */
      const stall = Promise.withResolvers();
      const items = 20_000;

      const iterator = bufferedAsyncMap(tracker.source(Number.POSITIVE_INFINITY), (item) => tracker.sub(item.id, (async function * () {
        if (item.id === 0) await stall.promise;
        yield tracker.value(item.id);
      })()));

      await pull(iterator, items);
      await settleGc(gc);

      // Sample every 1000th delivered item, clear of the stalled one and of
      // the in-flight tail.
      const live = tracker.live(id => id > 0 && id % 1000 === 0 && id < items - 1000);
      live.should.deep.equal({ items: 0, subs: 0, values: 0 });

      stall.resolve();
      await iterator.return();
    });

    for (const mode of /** @type {const} */ (['unordered', 'ordered'])) {
      it(`lets ended sub-iterators go when a step was queued behind their last one (mode: ${mode})`, async () => {
        const tracker = createTracker();
        const items = 50_000;
        /** @type {LiveCounts | undefined} */
        let live;

        // The filter idiom: every sub-iterator ends without a value. The
        // source is slow too, so main slots stay in flight, the balancing
        // pick lands on a sub-iterator whose first step is still pending, and
        // a second step queues behind it — one that resolves done without a
        // call once the first ends it. The last item measures while the
        // single pull is still pending.
        const iterator = bufferedAsyncMap(tracker.source(items + 1, true), (item) => tracker.sub(item.id, (async function * () {
          if (item.id === items) {
            await settleGc(gc);
            live = tracker.live(id => id % 50 === 0 && id < items - 1000);
            yield tracker.value(item.id);
            return;
          }
          await macrotask();
        })()), { mode });

        const first = await iterator.next();
        first.should.deep.equal({ value: { id: items } });
        await iterator.return();

        tracker.counts().subs.should.equal(items + 1);
        (live ?? { subs: Number.NaN }).should.deep.equal({ items: 0, subs: 0, values: 0 });
      });
    }

    it('lets every sub-iterator, value and item go once a shared iterable drains', async () => {
      const tracker = createTracker();
      /** @type {AsyncGenerator<{ id: number }> | undefined} */
      let shared;
      let handedOut = 0;

      // Handed to items 3 and 7; the test drops its own reference after the
      // second hand-out, so only the library can keep it alive.
      const iterator = bufferedAsyncMap(tracker.source(20), (item) => {
        if (item.id !== 3 && item.id !== 7) return slowStartCallback(tracker, 2)(item);
        const sub = shared ?? tracker.sub(-1, (async function * () {
          for (let i = 0; i < 3; i++) {
            await macrotask();
            yield tracker.value(-1);
          }
        })());
        handedOut += 1;
        shared = handedOut === 2 ? undefined : sub;
        return sub;
      }, { bufferSize: 6 });

      await pull(iterator, 100);
      const after = await iterator.next();
      after.should.deep.equal({ done: true, value: undefined });
      await settleGc(gc);

      tracker.live().should.deep.equal({ items: 0, subs: 0, values: 0 });
      iterator.should.be.an('object');
    });

    for (const mode of /** @type {const} */ (['unordered', 'ordered'])) {
      it(`lets delivered slots go at bufferSize 256 (mode: ${mode})`, async () => {
        const tracker = createTracker();
        const items = 20_000;

        const iterator = bufferedAsyncMap(tracker.source(Number.POSITIVE_INFINITY), (item) => tracker.sub(item.id, (async function * () {
          yield tracker.value(item.id);
        })()), { bufferSize: 256, mode });

        await pull(iterator, items);
        await settleGc(gc);

        tracker.live(id => id % 500 === 0 && id < items - 1000).should.deep.equal({ items: 0, subs: 0, values: 0 });
        await iterator.return();
      });
    }

    // Delivered slots must be collectable while the iterator stays open,
    // before any compaction of the slot bookkeeping: 20 pulls at bufferSize
    // 256 remove far fewer head slots than the live buffer holds, so only the
    // per-slot clearing at delivery can free them. One variant per parallel
    // array that holds a delivered slot's chain.
    /** @type {Array<{ callback: (tracker: Tracker) => (item: { id: number }) => unknown, mode: 'unordered' | 'ordered', name: string }>} */
    const headSlotVariants = [
      // bufferedPromises: each value settles at once, so a pull takes the
      // earliest settled slot in the buffer.
      { callback: (tracker) => async (item) => tracker.value(item.id), mode: 'unordered', name: 'unordered, instant' },
      // settledSlots: each item settles in its own macrotask turn, so every
      // pull parks and takes the first slot to settle, whose envelope sits in
      // the settledSlots Map until taken.
      {
        callback: (tracker) => async (item) => {
          for (let i = 0; i <= item.id; i++) await macrotask();
          return tracker.value(item.id);
        },
        mode: 'unordered',
        name: 'unordered, parked',
      },
      // bufferedSources: an ordered slot carries the sub-iterator it steps.
      { callback: (tracker) => (item) => tracker.sub(item.id, (async function * () { yield tracker.value(item.id); })()), mode: 'ordered', name: 'ordered, generator' },
    ];

    for (const { callback, mode, name } of headSlotVariants) {
      it(`lets delivered head slots go while the iterator stays open (${name})`, async () => {
        const tracker = createTracker();
        const iterator = bufferedAsyncMap(tracker.source(Number.POSITIVE_INFINITY), callback(tracker), { bufferSize: 256, mode });

        await pull(iterator, 20);
        await settleGc(gc);

        // Ids 0-15 are delivered and clear of the last delivered value, which
        // next()'s currentStep chain keeps by design.
        tracker.live(id => id < 16).should.deep.equal({ items: 0, subs: 0, values: 0 });
        iterator.should.be.an('object');
        await iterator.return();
      });
    }
  });

  for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
    it(`does not retain a thenable async-iterable callback result once its resolution is consumed (mode: ${mode})`, async function () {
      this.timeout(30_000);

      const { gc } = globalThis;

      if (typeof gc !== 'function') {
        this.skip();
        return;
      }

      /** @type {() => void} */
      const collect = gc;

      // A hybrid with no `next` (an execa-style subprocess, say): awaiting it
      // yields plain data, and nothing about it is left to close, so it must
      // not be held while the stream stays open.
      /** @type {Array<WeakRef<object>>} */
      const refs = [];
      const hybrids = 100;

      /**
       * @param {number} item
       * @returns {*}
       */
      const callback = (item) => {
        if (item >= hybrids) return item;
        const hybrid = {
          async * [Symbol.asyncIterator] () {
            yield 'never-seen';
          },
          /** @param {(value: number) => void} resolve */
          // eslint-disable-next-line unicorn/no-thenable -- the thenable hybrid is the shape under test
          then (resolve) {
            resolve(item);
          },
        };
        refs.push(new WeakRef(hybrid));
        return hybrid;
      };

      const iterator = bufferedAsyncMap(endlessSource(), callback, { mode });

      for (let i = 0; i < hybrids * 3; i++) {
        await iterator.next();
      }
      for (let i = 0; i < 3; i++) {
        collect();
        await new Promise(resolve => { setImmediate(resolve); });
      }
      const retained = refs.filter(ref => ref.deref() !== undefined).length;

      await iterator.return();

      refs.length.should.equal(hybrids);
      retained.should.equal(0);
    });
  }

  for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
    it(`does not retain a running thenable iterator callback result once its resolution is consumed (mode: ${mode})`, async function () {
      this.timeout(30_000);

      const { gc } = globalThis;

      if (typeof gc !== 'function') {
        this.skip();
        return;
      }

      /** @type {() => void} */
      const collect = gc;

      // A running iterator (callable `next`) that is also a thenable settling
      // to plain data: the await unwraps it, as nested for-await does, so it
      // is neither stepped nor held while the stream stays open. Holding it
      // for cleanup grew the heap by about 470 B per item.
      /** @type {Array<WeakRef<object>>} */
      const refs = [];
      const thenables = 100;

      /**
       * @param {number} item
       * @returns {*}
       */
      const callback = (item) => {
        if (item >= thenables) return item;
        const thenable = runningNeverSeen();
        // eslint-disable-next-line promise/prefer-await-to-then -- starting it is the shape under test
        thenable.next().catch(() => {});
        // eslint-disable-next-line unicorn/no-thenable -- the thenable iterator is the shape under test
        Object.defineProperty(thenable, 'then', {
          value: (/** @type {(value: number) => void} */ resolve) => { resolve(item); },
        });
        refs.push(new WeakRef(thenable));
        return thenable;
      };

      const iterator = bufferedAsyncMap(endlessSource(), callback, { mode });

      for (let i = 0; i < thenables * 3; i++) {
        await iterator.next();
      }
      for (let i = 0; i < 3; i++) {
        collect();
        await new Promise(resolve => { setImmediate(resolve); });
      }
      const retained = refs.filter(ref => ref.deref() !== undefined).length;

      await iterator.return();

      refs.length.should.equal(thenables);
      retained.should.equal(0);
    });
  }
});
