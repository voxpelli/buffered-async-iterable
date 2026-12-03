// Uneven-latency benchmarks: how each mode SCHEDULES work when items take
// different amounts of time, which is where unordered's lack of head-of-line
// blocking pays off. Run with `npm run bench:latency`.
//
// Deliberately a separate entry point from benchmark/index.js: the main suite
// measures per-item library overhead and its fixtures never wait on the event
// loop. Two families here, both with every 10th item slow:
//
//   - "macrotask turns": items wait setImmediate hops (1, or 20 for a slow
//     item). Deterministic and fast, so overhead and scheduling both show.
//   - "wall-clock": items wait real timers (1 ms, or 10 ms for a slow item),
//     like I/O. Library overhead is negligible next to the waits, so these
//     numbers are pure scheduling: how much a slow item blocks the others.

import {
  bench, do_not_optimize as doNotOptimize, group, run, summary,
} from 'mitata';

import { bufferedAsyncMap } from '../index.js';
import { asyncRange, drain } from './fixtures.js';

/** @type {Array<'unordered' | 'ordered' | 'eagerly-ordered'>} */
const MODES = ['unordered', 'ordered', 'eagerly-ordered'];

/**
 * Resolves after `turns` macrotask turns.
 *
 * @param {number} turns
 * @returns {Promise<void>}
 */
const macrotaskTurns = (turns) => new Promise(resolve => {
  let left = turns;
  const step = () => {
    left -= 1;
    if (left <= 0) resolve();
    else setImmediate(step);
  };
  setImmediate(step);
});

/**
 * @param {number} item
 * @returns {number} macrotask turns this item takes: 20 for every 10th item, else 1
 */
const turnsFor = (item) => (item % 10 === 0 ? 20 : 1);

/**
 * @param {number} item
 * @returns {Promise<number>}
 */
const unevenPlain = async (item) => {
  await macrotaskTurns(turnsFor(item));
  return item;
};

/**
 * @param {number} item
 * @returns {AsyncGenerator<number>}
 */
async function * unevenGenerator (item) {
  for (let i = 0; i < 3; i++) {
    await macrotaskTurns(turnsFor(item));
    yield item * 3 + i;
  }
}

for (const bufferSize of [6, 32]) {
  group(`macrotask turns: plain callbacks • bufferSize ${bufferSize}`, () => {
    summary(() => {
      for (const mode of MODES) {
        bench(`${mode} • plain • 500 • bufferSize ${bufferSize}`, async () => {
          doNotOptimize(await drain(bufferedAsyncMap(asyncRange(500), unevenPlain, { bufferSize, mode })));
        });
      }
    });
  });
  group(`macrotask turns: generator callbacks • bufferSize ${bufferSize}`, () => {
    summary(() => {
      for (const mode of MODES) {
        bench(`${mode} • generator • 200x3 • bufferSize ${bufferSize}`, async () => {
          doNotOptimize(await drain(bufferedAsyncMap(asyncRange(200), unevenGenerator, { bufferSize, mode })));
        });
      }
    });
  });
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
const sleep = (ms) => new Promise(resolve => {
  setTimeout(resolve, ms);
});

/**
 * @param {number} item
 * @returns {Promise<number>}
 */
const ioLikePlain = async (item) => {
  await sleep(item % 10 === 0 ? 10 : 1);
  return item;
};

for (const bufferSize of [6, 32]) {
  group(`wall-clock latency: plain callbacks • bufferSize ${bufferSize}`, () => {
    summary(() => {
      for (const mode of MODES) {
        bench(`${mode} • wall-clock • 200 • bufferSize ${bufferSize}`, async () => {
          doNotOptimize(await drain(bufferedAsyncMap(asyncRange(200), ioLikePlain, { bufferSize, mode })));
        });
      }
    });
  });
}

const args = process.argv.slice(2);
const filter = args.find((arg) => !arg.startsWith('--'));

await run({
  'throw': true,
  ...(args.includes('--json') ? { format: 'json' } : {}),
  // The filter is a maintainer-supplied CLI arg matched against bench names.
  // eslint-disable-next-line security/detect-non-literal-regexp
  ...(filter ? { filter: new RegExp(filter) } : {}),
});
