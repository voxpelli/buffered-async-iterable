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
