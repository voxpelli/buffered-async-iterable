// Compiled by test/type-contract.spec.js against the EMITTED declarations,
// alongside options-contract.ts and under the same two settings. The cancel
// channel: `input` (or a mergeIterables element) may be a function called
// once with the internal AbortSignal that synchronously returns an
// iterable. Zero diagnostics is the pass condition.
import { bufferedAsyncMap, mergeIterables } from './index.js';

declare function tail (signal: AbortSignal): AsyncIterable<string>;
const double = async (n: number): Promise<number> => n * 2;

// --- accepted, with the item type inferred through the function ---
const fromFactory: AsyncIterableIterator<number> = bufferedAsyncMap((signal: AbortSignal) => (signal.aborted ? [] : [1, 2]), double);
const fromAsyncFactory: AsyncIterableIterator<string> = bufferedAsyncMap(tail, async (line) => line.toUpperCase());
const fromIterableFactory: AsyncIterableIterator<number> = bufferedAsyncMap(() => new Set([1]), async (n) => n + 1, { mode: 'eagerly-ordered' });
const mergedFactories: AsyncIterableIterator<string> = mergeIterables([tail, ['static']], { mode: 'ordered' });
const mergedOnlyFactories: AsyncIterableIterator<string> = mergeIterables([tail, (signal: AbortSignal) => tail(signal)]);

// --- rejected ---
// @ts-expect-error an async function returns a promise, not an iterable
bufferedAsyncMap(async () => [1, 2], double);
// @ts-expect-error the function must return an iterable
bufferedAsyncMap(() => 42, double);
// @ts-expect-error a returned string is rejected, as a string input is
bufferedAsyncMap(() => 'abc', async (c: string) => c);
// @ts-expect-error the function receives an AbortSignal
bufferedAsyncMap((n: number) => [n], double);
// @ts-expect-error an async element returns a promise, not an iterable
mergeIterables([async () => [1]]);

export {
  fromAsyncFactory, fromFactory, fromIterableFactory, mergedFactories, mergedOnlyFactories,
};
