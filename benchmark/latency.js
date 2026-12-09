// Uneven-latency benchmarks: how each mode SCHEDULES work when items take
// different amounts of time, which is where unordered's lack of head-of-line
// blocking pays off. Run with `npm run bench:latency`.
//
// Deliberately a separate entry point from benchmark/index.js: the main suite
// measures per-item library overhead and its fixtures never wait on the event
// loop. Families here:
//
//   - "macrotask turns": items wait setImmediate hops (1, or 20 for a slow
//     item, every 10th). Deterministic and fast, so overhead and scheduling
//     both show. Run across bufferSize 1 (serial), 6 (the default), 16 and 64
//     (past the head-of-line threshold of about 21 for a 20-turn slow item: the
//     buffer hides the slow item once it holds its 20 turns of fast items plus
//     the slow one).
//   - "wall-clock": items wait real timers (1 ms, or 10 ms for a slow item),
//     like I/O. Library overhead is negligible next to the waits, so these
//     numbers are pure scheduling: how much a slow item blocks the others.
//   - "hops + work": every callback waits H macrotask hops (2, 16 or 128)
//     and the loop body busy-spins a fixed amount per item (one idle hop's
//     worth, calibrated at startup); the "no work" group is the same with no
//     spin. This is an event-loop-hop / consumer-work sweep, not a
//     latency/work ratio: the spin blocks the same event loop that advances
//     the hops, so a callback's latency stretches under consumer load and no
//     Little's-law knee at a predicted bufferSize should be read into it.
//     It shows how each mode's drain time scales with bufferSize when the
//     callbacks wait on the event loop and the consumer does work too.
//
// Run without a filter, it also prints two hand-measured tables (stdout, or
// stderr under --json so stdout stays one JSON document): time to the first
// value per mode (wall-clock callbacks), and callbacks wasted by an early
// `break` (a deterministic count). Each measurement waits for every callback
// it started to finish, so no leftover work bleeds into the next one.

import {
  bench, do_not_optimize as doNotOptimize, group, run, summary,
} from 'mitata';

import { bufferedAsyncMap } from '../index.js';
import { asyncRange, drain } from './fixtures.js';

/** @type {Array<'unordered' | 'ordered' | 'eagerly-ordered'>} */
const MODES = ['unordered', 'ordered', 'eagerly-ordered'];

const BUFFER_SIZES = [1, 6, 16, 64];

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

for (const bufferSize of BUFFER_SIZES) {
  group(`macrotask turns: plain callbacks • bufferSize ${bufferSize}`, () => {
    summary(() => {
      for (const mode of MODES) {
        bench(`${mode} • plain • 500 • bufferSize ${bufferSize}`, async () => {
          doNotOptimize(await drain(bufferedAsyncMap(asyncRange(500), unevenPlain, { bufferSize, mode })));
        });
      }
    });
  });
}

// Generator callbacks: the default size, plus 32, kept for continuity with
// numbers recorded before the bufferSize sweep above existed.
for (const bufferSize of [6, 32]) {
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

// ─── Event-loop-hop / consumer-work sweep ─────────────────────────────────

/**
 * Milliseconds one idle macrotask turn takes on this runtime: the size of
 * the consumer's per-item spin.
 *
 * @returns {Promise<number>}
 */
const calibrateTurnMs = async () => {
  const hops = 2000;
  await macrotaskTurns(hops); // warm-up
  const started = performance.now();
  await macrotaskTurns(hops);
  return (performance.now() - started) / hops;
};

const turnMs = await calibrateTurnMs();

/**
 * Busy-waits `ms` milliseconds: synchronous consumer work, no event-loop yield.
 *
 * @param {number} ms
 * @returns {void}
 */
const spin = (ms) => {
  const started = performance.now();
  // eslint-disable-next-line no-empty -- the busy wait is the point
  while (performance.now() - started < ms) {}
};

/**
 * Drains an async iterable, spinning `workMs` per value in the loop body.
 *
 * @param {AsyncIterable<unknown>} iterable
 * @param {number} workMs
 * @returns {Promise<unknown>}
 */
const consumeWithWork = async (iterable, workMs) => {
  let last;
  for await (const value of iterable) {
    spin(workMs);
    last = value;
  }
  return last;
};

/**
 * @param {number} turns
 * @returns {(item: number) => Promise<number>}
 */
const waitTurns = (turns) => async (item) => {
  await macrotaskTurns(turns);
  return item;
};

const SWEEP_ITEMS = 200;

for (const hops of [2, 16, 128]) {
  const callback = waitTurns(hops);
  group(`${hops} hops + work: plain callbacks`, () => {
    summary(() => {
      for (const bufferSize of BUFFER_SIZES) {
        for (const mode of MODES) {
          bench(`${mode} • ${hops} hops + work • ${SWEEP_ITEMS} • bufferSize ${bufferSize}`, async () => {
            doNotOptimize(await consumeWithWork(bufferedAsyncMap(asyncRange(SWEEP_ITEMS), callback, { bufferSize, mode }), turnMs));
          });
        }
      }
    });
  });
}

{
  const callback = waitTurns(16);
  group('16 hops, no work: plain callbacks', () => {
    summary(() => {
      for (const bufferSize of BUFFER_SIZES) {
        for (const mode of MODES) {
          bench(`${mode} • 16 hops, no work • ${SWEEP_ITEMS} • bufferSize ${bufferSize}`, async () => {
            doNotOptimize(await drain(bufferedAsyncMap(asyncRange(SWEEP_ITEMS), callback, { bufferSize, mode })));
          });
        }
      }
    });
  });
}

// ─── Hand-measured: time to first value, wasted work on break ─────────────

/**
 * Counts callbacks started and settled, so a measurement can wait until
 * every callback it started has finished before the next one begins: no
 * leftover macrotask work bleeds into the next sample.
 *
 * @param {(item: number) => Promise<number>} inner
 * @returns {{ callback: (item: number) => Promise<number>, started: () => number, idle: () => Promise<void> }}
 */
const tracked = (inner) => {
  let started = 0;
  let settled = 0;
  /** @type {(() => void) | undefined} */
  let onIdle;
  return {
    callback: async (item) => {
      started += 1;
      try {
        return await inner(item);
      } finally {
        settled += 1;
        if (settled === started) onIdle?.();
      }
    },
    started: () => started,
    idle: () => (settled === started
      ? Promise.resolve()
      : new Promise(resolve => { onIdle = resolve; })),
  };
};

/**
 * @param {number[]} xs
 * @returns {number}
 */
const median = (xs) => {
  const sorted = xs.toSorted((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? /** @type {number} */ (sorted[mid]) : (/** @type {number} */ (sorted[mid - 1]) + /** @type {number} */ (sorted[mid])) / 2;
};

const args = process.argv.slice(2);
const json = args.includes('--json');
const filter = args.find((arg) => !arg.startsWith('--'));

if (!filter) {
  /**
   * @param {string} line
   * @returns {boolean}
   */
  const print = (line) => (json ? process.stderr : process.stdout).write(line + '\n');

  // Wall-clock callbacks (1 ms, 10 ms for every 10th): item 0 is slow, so
  // the ordered modes wait ~10 ms on it for the first value while unordered
  // can deliver item 1 after ~1 ms (any bufferSize above 1).
  const samples = 11;
  print('');
  print('time to first value (median of ' + samples + ', ms; wall-clock callbacks, item 0 slow)');
  print('| mode | ' + BUFFER_SIZES.map(size => `bufferSize ${size}`).join(' | ') + ' |');
  print('| --- | ' + BUFFER_SIZES.map(() => '---:').join(' | ') + ' |');
  // Every round runs each (mode, bufferSize) cell once, and the order is
  // reversed on alternate rounds, so warm-up or host drift during the run is
  // spread across the modes instead of showing up as a mode difference.
  const cells = MODES.flatMap(mode => BUFFER_SIZES.map(bufferSize => ({ mode, bufferSize })));
  /** @type {Map<string, number[]>} */
  const timesByCell = new Map(cells.map(({ bufferSize, mode }) => [`${mode}@${bufferSize}`, []]));
  for (let round = 0; round < samples; round++) {
    for (const { bufferSize, mode } of (round % 2 ? cells.toReversed() : cells)) {
      const counter = tracked(ioLikePlain);
      const started = performance.now();
      const iterator = bufferedAsyncMap(asyncRange(500), counter.callback, { bufferSize, mode });
      await iterator.next();
      timesByCell.get(`${mode}@${bufferSize}`)?.push(performance.now() - started);
      await iterator.return();
      await counter.idle();
    }
  }
  /** @type {Record<string, Record<number, number>>} */
  const firstValue = {};
  for (const mode of MODES) {
    /** @type {Record<number, number>} */
    const row = {};
    for (const bufferSize of BUFFER_SIZES) {
      row[bufferSize] = median(timesByCell.get(`${mode}@${bufferSize}`) ?? []);
    }
    firstValue[mode] = row;
    print(`| ${mode} | ` + BUFFER_SIZES.map(size => (row[size] ?? Number.NaN).toFixed(3)).join(' | ') + ' |');
  }

  // Deterministic: callbacks started minus values consumed when the loop
  // breaks after k values. Up to bufferSize callbacks are in flight at any
  // time, and aborts don't cancel them, so the waste is about bufferSize.
  const breakAfter = 10;
  print('');
  print(`wasted callbacks after a break at k = ${breakAfter} (started − consumed; uneven macrotask-turn callbacks)`);
  print('| mode | ' + BUFFER_SIZES.map(size => `bufferSize ${size}`).join(' | ') + ' |');
  print('| --- | ' + BUFFER_SIZES.map(() => '---:').join(' | ') + ' |');
  /** @type {Record<string, Record<number, number>>} */
  const wasted = {};
  for (const mode of MODES) {
    /** @type {Record<number, number>} */
    const row = {};
    for (const bufferSize of BUFFER_SIZES) {
      const counter = tracked(unevenPlain);
      let consumed = 0;
      for await (const value of bufferedAsyncMap(asyncRange(500), counter.callback, { bufferSize, mode })) {
        doNotOptimize(value);
        consumed += 1;
        if (consumed === breakAfter) break;
      }
      row[bufferSize] = counter.started() - consumed;
      await counter.idle();
    }
    wasted[mode] = row;
    print(`| ${mode} | ` + BUFFER_SIZES.map(size => String(row[size])).join(' | ') + ' |');
  }
  print('');
  print(JSON.stringify({ calibratedTurnMs: turnMs, firstValueMs: firstValue, firstValueSchedule: `${samples} interleaved rounds over ${cells.map(({ bufferSize, mode }) => `${mode}@${bufferSize}`).join(',')}, reversed on odd rounds`, wastedCallbacks: { breakAfter, wasted } }));
}

await run({
  'throw': true,
  ...(json ? { format: 'json' } : {}),
  // The filter is a maintainer-supplied CLI arg matched against bench names.
  // eslint-disable-next-line security/detect-non-literal-regexp
  ...(filter ? { filter: new RegExp(filter) } : {}),
});
