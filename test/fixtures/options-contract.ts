// Compiled by test/type-contract.spec.js against the EMITTED declarations
// (copied next to this file as ./index.d.ts), once with and once without
// exactOptionalPropertyTypes. Zero diagnostics is the pass condition: each
// accept case must compile, and each @ts-expect-error must be used (an unused
// one is itself a diagnostic).
import { bufferedAsyncMap, mergeIterables } from './index.js';
import type { BufferedAsyncMapOptions } from './index.js';

declare const flag: boolean;
declare const signal: AbortSignal | undefined;
declare const legacyBag: { ordered?: boolean, bufferSize?: number };
declare const anyMode: 'unordered' | 'ordered' | 'eagerly-ordered';
declare const options: BufferedAsyncMapOptions;

const input = [1, 2, 3];
const double = async (n: number): Promise<number> => n * 2;

// --- accepted ---
bufferedAsyncMap(input, double);
bufferedAsyncMap(input, double, {});
bufferedAsyncMap(input, double, { bufferSize: 2, signal, cleanupTimeout: undefined });
bufferedAsyncMap(input, double, { mode: undefined, errors: undefined, lookahead: undefined, ordered: undefined });
bufferedAsyncMap(input, double, { ordered: flag });
bufferedAsyncMap(input, double, { ordered: flag, errors: 'fail-fast' });
bufferedAsyncMap(input, double, { ordered: true, errors: 'fail-in-order' });
bufferedAsyncMap(input, double, { mode: 'ordered', errors: 'fail-in-order' });
bufferedAsyncMap(input, double, { mode: 'eagerly-ordered', lookahead: 2, errors: 'fail-in-order' });
bufferedAsyncMap(input, double, { mode: flag ? 'ordered' : 'eagerly-ordered', errors: 'fail-in-order' });
bufferedAsyncMap(input, double, { mode: flag ? 'ordered' : 'unordered' });
bufferedAsyncMap(input, double, { mode: anyMode });
bufferedAsyncMap(input, double, { mode: anyMode, errors: flag ? 'fail-fast' : 'fail-eventually' });
bufferedAsyncMap(input, double, { ...legacyBag });
bufferedAsyncMap(input, double, options);
bufferedAsyncMap(input, double, { ...options, bufferSize: 3 });
mergeIterables([input], { mode: 'eagerly-ordered', lookahead: 1, errors: 'fail-fast' });
mergeIterables([input], { ordered: true, errors: 'fail-in-order' });

// The options union must not disturb inference of the yielded type.
const inferred: AsyncIterableIterator<number> = bufferedAsyncMap(input, double, { mode: 'eagerly-ordered', lookahead: 2 });
const inferredFromGenerator: AsyncIterableIterator<string> = bufferedAsyncMap(input, async function * (n) { yield String(n); }, { mode: 'ordered', errors: 'fail-in-order' });
const merged: AsyncIterableIterator<number> = mergeIterables([input], { mode: 'ordered' });

// --- rejected ---
// @ts-expect-error fail-in-order needs an ordered mode; the default is unordered
bufferedAsyncMap(input, double, { errors: 'fail-in-order' });
// @ts-expect-error fail-in-order needs an ordered mode
bufferedAsyncMap(input, double, { mode: 'unordered', errors: 'fail-in-order' });
// @ts-expect-error a widened boolean cannot prove an ordered mode
bufferedAsyncMap(input, double, { ordered: flag, errors: 'fail-in-order' });
// @ts-expect-error the mode may be unordered
bufferedAsyncMap(input, double, { mode: flag ? 'ordered' : 'unordered', errors: 'fail-in-order' });
// @ts-expect-error lookahead is eagerly-ordered only
bufferedAsyncMap(input, double, { lookahead: 2 });
// @ts-expect-error lookahead is eagerly-ordered only
bufferedAsyncMap(input, double, { mode: 'ordered', lookahead: 2 });
// @ts-expect-error lookahead is eagerly-ordered only
bufferedAsyncMap(input, double, { ordered: true, lookahead: 2 });
// @ts-expect-error the unpublished string spelling is gone
bufferedAsyncMap(input, double, { ordered: 'eager' });
// @ts-expect-error unknown mode
bufferedAsyncMap(input, double, { mode: 'eager' });
// @ts-expect-error fail-in-order needs an ordered mode, for mergeIterables too
mergeIterables([input], { errors: 'fail-in-order' });

// A wide wrapper interface does not flow through (some of its combinations
// throw): wrappers re-export BufferedAsyncMapOptions instead.
interface WrapperOptions { mode?: 'unordered' | 'ordered' | 'eagerly-ordered', lookahead?: number, errors?: 'fail-eventually' | 'fail-fast' | 'fail-in-order' }
declare const wrapperOptions: WrapperOptions;
// @ts-expect-error wide wrapper bags are not assignable
bufferedAsyncMap(input, double, wrapperOptions);

// --- known gap: rejected at runtime only (typing it would break legacy spreads) ---
bufferedAsyncMap(input, double, { mode: 'ordered', ordered: true });

export { inferred, inferredFromGenerator, merged };
