// Throughput & overhead benchmarks. Registers benches on import — the
// run() call lives in benchmark/index.js.

import {
  bench, do_not_optimize as doNotOptimize, group, summary,
} from 'mitata';

import { bufferedAsyncMap } from '../index.js';
import {
  asyncRange, drain, fanOut, fanOutOne, filterOutAll, identity, syncRange,
} from './fixtures.js';

// 1. The per-item "tax": how much does routing an async iterable through
//    bufferedAsyncMap cost versus a plain `for await` over the source? This is
//    the headline regression guard — if the library gets slower per item, it
//    shows up here first. .gc('inner') removes cross-iteration GC noise from
//    the heavy per-item allocation (promise envelopes, { signal } objects).
group('overhead: bufferedAsyncMap vs raw for-await', () => {
  for (const count of [100, 1000, 10000]) {
    summary(() => {
      bench(`raw for-await • ${count}`, async () => {
        doNotOptimize(await drain(asyncRange(count)));
      }).gc('inner');
      bench(`bufferedAsyncMap • ${count}`, async () => {
        doNotOptimize(await drain(bufferedAsyncMap(asyncRange(count), identity)));
      }).gc('inner');
    });
  }
});

// 2. bufferSize scaling. Larger buffers mean more in-flight promises and
//    more per-slot bookkeeping — with instant callbacks there is no
//    concurrency to buy, so the curve should be flat: a slope means some
//    per-item path is O(bufferSize). 6 is the default every user runs; 256 is
//    where an O(bufferSize)-per-item path becomes visible.
group('bufferSize scaling', () => {
  const count = 10000;

  summary(() => {
    for (const bufferSize of [1, 4, 6, 16, 64, 256, 1000, 3000, 10_000, 14_000, 20_000]) {
      bench(`bufferSize: ${bufferSize}`, async () => {
        doNotOptimize(await drain(bufferedAsyncMap(asyncRange(count), identity, { bufferSize })));
      }).gc('inner');
    }
  });
});

// Isolate producer-side settlement from the consumer's ready-slot scan: the
// whole batch is dispatched and blocked on one gate (a callback is dispatched
// only once its source pull settles, so this waits for every callback to
// arrive), then the gate releases them all. The benchmark waits for all
// callback settlements before cleanup, and performs no consumer pull.
group('unordered settlement: bufferSize scaling', () => {
  for (const bufferSize of [64, 256, 10_000]) {
    bench(`settle batch: ${bufferSize}`, async () => {
      /** @type {PromiseWithResolvers<void>} */
      const gate = Promise.withResolvers();
      /** @type {PromiseWithResolvers<void>} */
      const arrived = Promise.withResolvers();
      /** @type {PromiseWithResolvers<void>} */
      const settled = Promise.withResolvers();
      let waiting = 0;
      let count = 0;
      const iterator = bufferedAsyncMap(asyncRange(bufferSize), async (item) => {
        waiting += 1;
        if (waiting === bufferSize) arrived.resolve();
        await gate.promise;
        count += 1;
        if (count === bufferSize) settled.resolve();
        return item;
      }, { bufferSize, mode: 'unordered' });
      await arrived.promise;
      gate.resolve();
      await settled.promise;
      // The last callback body ran, but its result reaches the buffer a few
      // microtasks later; one macrotask hop lets every slot record its
      // settlement before return() stops recording. One hop per batch.
      await new Promise((resolve) => { setImmediate(resolve); });
      await iterator.return();
    }).gc('inner');
  }
});

// 2a. bufferSize scaling with generator callbacks. Each item fans out into a
//     sub-iterator, so the unordered balancing pick (one per slot, over the
//     in-flight count of every live sub-iterator) scales with live
//     sub-iterators — the plain-callback group above never reaches it.
//     2048 is where a per-join or per-leave cost that grows with the
//     rotation becomes visible.
group('bufferSize scaling: generator callbacks', () => {
  const count = 2500;

  summary(() => {
    for (const bufferSize of [1, 6, 64, 256, 2048]) {
      bench(`generator bufferSize: ${bufferSize}`, async () => {
        doNotOptimize(await drain(bufferedAsyncMap(asyncRange(count), fanOut, { bufferSize })));
      }).gc('inner');
    }
  });

  // The filter idiom (generators that yield nothing) and one-value
  // generators: almost all of the cost is joining and leaving the rotation,
  // so these cells pin the per-fan-out bookkeeping. They turned back two
  // designs that sped up the four-value cells above: one record per
  // sub-iterator, created and looked up through a WeakMap at each join
  // (filter idiom +6-13% at bufferSize 64-256), and the same record found by
  // scanning the rotation instead (up to +97% at 2048).
  for (const [label, callback] of /** @type {const} */ ([['filter', filterOutAll], ['one-value', fanOutOne]])) {
    summary(() => {
      for (const bufferSize of [6, 64, 256, 2048]) {
        bench(`${label} generator bufferSize: ${bufferSize}`, async () => {
          doNotOptimize(await drain(bufferedAsyncMap(asyncRange(10_000), callback, { bufferSize })));
        }).gc('inner');
      }
    });
  }
});

// 2b. Eager lane retirement. mode: 'eagerly-ordered' retires one lane per source
//     item via lanes.shift() — an O(bufferSize) memmove — so per-item
//     bookkeeping scales with the buffer. This curve watches that
//     O(count × bufferSize) debt (CLAUDE.md, "Benchmarks"); a super-linear
//     kink here is the regression signal.
group('eager lane retirement: bufferSize scaling', () => {
  const count = 10000;

  summary(() => {
    for (const bufferSize of [1, 4, 6, 16, 64, 256]) {
      bench(`eager bufferSize: ${bufferSize}`, async () => {
        doNotOptimize(await drain(bufferedAsyncMap(asyncRange(count), identity, { bufferSize, mode: 'eagerly-ordered' })));
      }).gc('inner');
    }
  });
});

// 3. The two dispatch loops. ordered:false picks the least-targeted iterator
//    (in-flight counters); ordered:true feeds from the newest sub-iterator and
//    splices new buffer slots into place. Guards both loops and the ordered-insertion
//    splice.
group('dispatch loop: ordered vs unordered', () => {
  for (const count of [1000, 10000]) {
    summary(() => {
      bench(`ordered: false • ${count}`, async () => {
        doNotOptimize(await drain(bufferedAsyncMap(asyncRange(count), identity, { ordered: false })));
      }).gc('inner');
      bench(`ordered: true • ${count}`, async () => {
        doNotOptimize(await drain(bufferedAsyncMap(asyncRange(count), identity, { ordered: true })));
      }).gc('inner');
    });
  }
});

// 4. Input shape. A sync iterable or a plain array is wrapped by
//    makeIterableAsync before iteration — a distinct code path from feeding an
//    async generator. Guards that wrapping cost stays in line with the native
//    async-iterable case.
group('input shape: async generator vs sync iterable vs array', () => {
  const count = 10000;
  const fixedArray = [...syncRange(count)];

  summary(() => {
    bench('async generator', async () => {
      doNotOptimize(await drain(bufferedAsyncMap(asyncRange(count), identity)));
    }).gc('inner');
    bench('sync iterable', async () => {
      doNotOptimize(await drain(bufferedAsyncMap(syncRange(count), identity)));
    }).gc('inner');
    bench('array', async () => {
      doNotOptimize(await drain(bufferedAsyncMap(fixedArray, identity)));
    }).gc('inner');
  });
});
