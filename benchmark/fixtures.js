// Shared fixtures for the mitata benchmark suite.
//
// IMPORTANT: benchmarks here measure *library overhead* — the bookkeeping cost
// of bufferedAsyncMap / mergeIterables per item — not simulated I/O latency.
// Fixtures therefore never use timers; every value resolves on the microtask
// queue. A `setTimeout`-based source would make every benchmark measure the
// event loop instead of the library.

/**
 * Async iterable yielding integers `0 .. count - 1` with no artificial delay.
 *
 * @param {number} count
 * @returns {AsyncGenerator<number>}
 */
export async function * asyncRange (count) {
  for (let i = 0; i < count; i++) {
    yield i;
  }
}

/**
 * Sync iterable yielding integers `0 .. count - 1`. Exercises the
 * sync-fallback dispatch (captured `Symbol.iterator` member fed through the
 * `makeIterableAsync` shim) — no async-generator fixture reaches it.
 *
 * @param {number} count
 * @returns {Generator<number>}
 */
export function * syncRange (count) {
  for (let i = 0; i < count; i++) {
    yield i;
  }
}

/**
 * Minimal-work async callback — isolates the library's per-item dispatch
 * overhead from the callback's own cost.
 *
 * @param {number} item
 * @returns {Promise<number>}
 */
export const identity = async (item) => item;

/**
 * Callback that always rejects — drives the `fail-fast` short-circuit and the
 * `fail-eventually` `AggregateError` accumulation paths.
 *
 * @param {number} item
 * @returns {Promise<never>}
 */
export const rejectingCallback = async (item) => {
  throw new Error('benchmark rejection ' + item);
};

/**
 * Async-generator callback: each input item fans out into 4 values. Exercises
 * the sub-iterator path (subIterators stack + least-targeted load
 * balancing).
 *
 * @param {number} item
 * @returns {AsyncGenerator<number>}
 */
export async function * fanOut (item) {
  for (let i = 0; i < 4; i++) {
    yield item * 4 + i;
  }
}

/**
 * Async-generator callback that yields nothing: the filter idiom
 * (`if (keep(item)) yield item`) with nothing kept. Every sub-iterator joins
 * the rotation, takes one step and leaves, so the cost is all fan-out
 * bookkeeping and no value is ever delivered from it.
 *
 * @param {number} item
 * @returns {AsyncGenerator<number>}
 */
export async function * filterOutAll (item) {
  if (item < 0) yield item;
}

/**
 * Async-generator callback yielding exactly one value: one join, one value
 * and one leave per item.
 *
 * @param {number} item
 * @returns {AsyncGenerator<number>}
 */
export async function * fanOutOne (item) {
  yield item;
}

/**
 * Drains an async iterable and returns the last value seen, so callers can
 * feed it to `do_not_optimize` and keep the JIT from eliminating the loop.
 *
 * @param {AsyncIterable<unknown>} iterable
 * @returns {Promise<unknown>}
 */
export async function drain (iterable) {
  let last;
  for await (const value of iterable) {
    last = value;
  }
  return last;
}
