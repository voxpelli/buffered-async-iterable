// Mode comparison with instant callbacks. Registers benches on import — the
// run() call lives in benchmark/index.js.
//
// Every callback settles on the microtask queue, so these numbers are each
// mode's per-item bookkeeping cost, not its concurrency: unordered's
// advantage (no head-of-line blocking) only shows under uneven latency,
// which benchmark/latency.js measures.

import {
  bench, do_not_optimize as doNotOptimize, group, summary,
} from 'mitata';

import { bufferedAsyncMap } from '../index.js';
import {
  asyncRange, drain, fanOut, identity,
} from './fixtures.js';

/** @type {Array<'unordered' | 'ordered' | 'eagerly-ordered'>} */
const MODES = ['unordered', 'ordered', 'eagerly-ordered'];

group('modes: instant plain callbacks', () => {
  summary(() => {
    for (const mode of MODES) {
      bench(`${mode} • plain • 10000`, async () => {
        doNotOptimize(await drain(bufferedAsyncMap(asyncRange(10_000), identity, { mode })));
      }).gc('inner');
    }
  });

  summary(() => {
    for (const bufferSize of [10_000, 14_000]) {
      for (const mode of MODES) {
        bench(`${mode} • plain • 10000 • bufferSize ${bufferSize}`, async () => {
          doNotOptimize(await drain(bufferedAsyncMap(asyncRange(10_000), identity, { bufferSize, mode })));
        }).gc('inner');
      }
    }
  });
});

group('modes: instant generator callbacks', () => {
  summary(() => {
    for (const mode of MODES) {
      bench(`${mode} • generator • 2500x4`, async () => {
        doNotOptimize(await drain(bufferedAsyncMap(asyncRange(2500), fanOut, { mode })));
      }).gc('inner');
    }
  });
});
