/* eslint-disable promise/prefer-await-to-then */

import { arrayDeleteInPlace, makeIterableAsync, normalizeError } from './lib/misc.js';
import {
  isAsyncIterable, isInstanceOf, isSpecObject,
} from './lib/type-checks.js';

// Tags the internal catch-envelope produced when a source / sub-iterator
// next() rejects (or throws synchronously). A private symbol cannot collide
// with properties on foreign IteratorResults — discriminating on a string
// key ('err' in result) silently converted spec-legal results that happened
// to carry their own `err` property into error envelopes, dropping values.
const ERR = Symbol('bufferedAsyncMap error');

// `mode: 'eagerly-ordered'` look-ahead default: how many values a not-yet-at-head lane
// may buffer before it parks (backpressure). 1 captures the fan-out win — the
// expensive work is before the first yield — while keeping total buffering
// bounded at bufferSize × lookahead regardless of generator length. The caller
// can override it with the `lookahead` option (eagerly-ordered only).
const DEFAULT_LANE_LOOKAHEAD = 1;

// The unordered/ordered slot bookkeeping drops its dead prefix (delivered
// head slots) once it is at least this long and at least as long as the live
// part: amortized O(1) per delivery with no allocation (a splice() of the
// prefix allocates its removed-elements array, +30-60 B per value), and rare
// enough that a small buffer doesn't copy on every delivery.
const MIN_COMPACT = 16;

// Placeholder for `lane.pending` while a lane step's foreign .next() call is
// still on the stack (see pumpLane). Already settled, so racing it retains
// nothing.
const STEP_STARTING = Promise.resolve();

// The catch-envelope brand: only objects minted by the two catch handlers
// below are internal. The symbol alone is spoofable — a Proxy get-trap can
// answer ANY key, including a private symbol, with a same-realm Error — so
// membership here is the only check: WeakSet#has invokes no traps, where an
// `in` probe would invoke a has-trap for-await never consults. ERR is read
// only off a confirmed member. WeakSet, so settled envelopes stay collectable.
/** @type {WeakSet<object>} */
const errEnvelopes = new WeakSet();

// Hoisted rejection-normalizers for safeStep — module-level so the hot pull
// path allocates zero catch closures per slot (they close over nothing but
// module scope).

/**
 * @param {unknown} err
 * @returns {{ [ERR]: Error }}
 */
const catchSubStepErr = (err) => {
  const envelope = { [ERR]: normalizeError(err, 'Unknown subiterator error') };
  errEnvelopes.add(envelope);
  return envelope;
};

/**
 * @param {unknown} err
 * @returns {{ [ERR]: Error }}
 */
const catchMainStepErr = (err) => {
  const envelope = { [ERR]: normalizeError(err, 'Unknown iterator error') };
  errEnvelopes.add(envelope);
  return envelope;
};

/**
 * One pull step: calls `.next()`, settles the result with a plain `await` —
 * for-await's Await — and passes it, or the ERR envelope for any failure
 * (sync throw, throwing `constructor` getter, rejection), to `onResult`.
 *
 * Invariants (test/hostile-results.spec.js, "settled like for-await"):
 * - never `.then()`/`.catch()` the foreign promise: that invokes an own
 *   `then` override, which Await on a native promise does not;
 * - never resolve a promise with the foreign IteratorResult: that reads its
 *   `then`, which for-await never does;
 * - `onResult` runs on a later microtask, never in the caller's frame.
 *
 * @template V
 * @template E
 * @param {AsyncIterator<V, void, void>} iterator
 * @param {(err: unknown) => { [ERR]: Error }} onNextError
 * @param {(result: IteratorResult<V, void> | { [ERR]: Error }) => E | PromiseLike<E>} onResult
 * @returns {Promise<E>}
 */
const safeStep = async (iterator, onNextError, onResult) => {
  /** @type {IteratorResult<V, void> | { [ERR]: Error }} */
  let result;
  try {
    result = await iterator.next();
  } catch (err) {
    // Awaited: a sync throw gets here with no suspension yet, and onResult
    // closes over this function's own, not-yet-assigned, return value.
    result = await onNextError(err);
  }
  return onResult(result);
};

/**
 * Closes one iterator like for-await's AsyncIteratorClose: ONE read of the
 * `return` member (GetMethod), the captured method invoked, its result
 * settled with a plain `await` (no own-`then` call) and checked to be an
 * object (no second `then` read): a non-object answer is a TypeError, as in
 * AsyncIteratorClose. Async, so a throwing getter or body is a rejection —
 * callers settle it with allSettled, and only doCleanup's first batch can
 * surface it (to the first plain closer). The one close implementation.
 *
 * @param {object} iterator
 * @returns {Promise<void>}
 */
const closeIterator = async (iterator) => {
  const returnMethod = /** @type {{ 'return'?: unknown }} */ (iterator).return;
  if (typeof returnMethod === 'function') {
    // Reflect.apply, as at every captured foreign method: `fn.call()` reads
    // the function's own `call` property; native Call() does not.
    const result = /** @type {unknown} */ (await Reflect.apply(returnMethod, iterator, []));
    if (!isSpecObject(result)) throw new TypeError('Expected the return() method to resolve to an object');
  }
};

// subIteratorFromResolved's answer when the stream closed or aborted during
// the member read: a fan-out it declined to acquire, not plain data.
const NOT_ACQUIRED = Symbol('not acquired');

/**
 * GetMethod re-read of a settled callback result: a single [[Get]] of the
 * member (no `in` probe — a has-trap is never consulted, matching for-await).
 * Re-read after the await rather than trusting dispatch time, because `await
 * callbackResult` can resolve to something other than the iterable that was
 * dispatched (a thenable-hybrid). A callable member fans out; a nullish or
 * non-callable member means the resolved value is plain data (returns
 * undefined). The read and the call are foreign operations — a throw
 * propagates for the caller to surface as a stream error, and a callable
 * member returning a non-object is the same protocol violation it is for
 * for-await. The ONE shared implementation for every dispatch mode — the
 * eager lane path must never drift from this fan-out.
 *
 * The member read can itself close the stream or abort it (a getter):
 * `closing` is re-checked right after the read, before either the call or
 * the plain-data fallback, and when it holds the member is never called and
 * NOT_ACQUIRED is returned — nothing is acquired, and nothing delivered as
 * data, once nothing can be delivered (test/return.spec.js).
 *
 * @template R
 * @param {unknown} resolved
 * @param {() => boolean} closing
 * @returns {AsyncIterator<R, void, void> | typeof NOT_ACQUIRED | undefined}
 */
const subIteratorFromResolved = (resolved, closing) => {
  const method = isSpecObject(resolved)
    ? /** @type {{ [Symbol.asyncIterator]?: unknown }} */ (resolved)[Symbol.asyncIterator]
    : undefined;
  if (closing()) return NOT_ACQUIRED;
  if (typeof method !== 'function') return;
  const candidate = /** @type {unknown} */ (Reflect.apply(method, resolved, []));
  if (!isSpecObject(candidate)) {
    throw new TypeError('Expected the callback result Symbol.asyncIterator method to return an object');
  }
  return /** @type {AsyncIterator<R, void, void>} */ (candidate);
};

/**
 * GetIterator over an already-validated source, invoking the CAPTURED method
 * (never a re-read). The async arm checks the iterator eagerly —
 * GetIteratorFromMethod parity: native for-await throws right here for a
 * non-object iterator; entering the pipeline instead would surface it later
 * as a deferred, unbranded stream error. The sync arm has no such eager
 * check — its captured method is invoked lazily inside the shim (eager
 * invocation would add a construction-time side effect) and for-of brands
 * its own TypeError there.
 *
 * @template T
 * @param {unknown} source
 * @param {unknown} asyncMethod callable, or absent when `syncMethod` is callable
 * @param {unknown} syncMethod
 * @returns {AsyncIterator<T, void, void>}
 */
function openSource (source, asyncMethod, syncMethod) {
  if (typeof asyncMethod === 'function') {
    const candidate = /** @type {unknown} */ (Reflect.apply(asyncMethod, source, []));
    if (!isSpecObject(candidate)) throw new TypeError('Expected the Symbol.asyncIterator method to return an object');
    return /** @type {AsyncIterator<T, void, void>} */ (candidate);
  }
  return makeIterableAsync({
    [Symbol.iterator]: () => /** @type {Iterator<T>} */ (Reflect.apply(/** @type {() => Iterator<T>} */ (syncMethod), source, [])),
  })[Symbol.asyncIterator]();
}

/**
 * Cross-realm-safe string detector: `instanceof String` misses boxed
 * strings from another realm (node:vm), and Symbol.toStringTag makes the
 * Object.prototype.toString brand spoofable — the String.prototype method
 * brand check is the reliable probe.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isString (value) {
  if (typeof value === 'string') return true;
  if (!value || typeof value !== 'object') return false;
  try {
    String.prototype.toString.call(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * @template T
 * @param {AsyncIterable<T> | Iterable<T> | ReadonlyArray<T>} item
 * @returns {AsyncIterable<T>}
 */
async function * yieldIterable (item) {
  yield * item;
}

/**
 * Merge several async (or sync) iterables in parallel. Items are yielded as
 * they become available. Returns the underlying `bufferedAsyncMap` iterator
 * directly so it picks up `Symbol.asyncDispose` (Node 22's native async
 * generators don't carry one) and the proper return type. Thin wrapper —
 * see `bufferedAsyncMap` for the full semantics of each option.
 *
 * Note: construction is eager — the input array AND its elements are
 * validated at call time, not at first `.next()`. A bad element (including
 * a non-callable protocol member) would otherwise surface minutes later as
 * a deferred fail-eventually TypeError (possibly wrapped in an
 * AggregateError) after every healthy source drained. Strings — primitive
 * or boxed — are deliberately rejected even though they're iterable:
 * merging 'abc' as the chars 'a','b','c' is almost always a caller mistake
 * — spread the string explicitly if chars are wanted. The protocol member
 * is read once here and re-read at iteration, so elements with exotic
 * one-shot getter members are unsupported — deliberately stricter than the
 * main input, whose member is captured on a single read and invoked.
 * Residual deferred case: only *callability* is checked here — invoking the
 * member at validation time would be a construction-time side effect — so an
 * element whose callable member then returns a non-object still surfaces as
 * the deferred consume-time TypeError this validation otherwise prevents.
 *
 * @template T
 * @param {ReadonlyArray<AsyncIterable<T> | (Iterable<T> & object) | ReadonlyArray<T> | ((signal: AbortSignal) => AsyncIterable<T> | (Iterable<T> & object) | ReadonlyArray<T>)>} input array (readonly arrays and `as const` tuples included) of (async) iterables to merge — validated eagerly, string elements rejected; an element may be a function, called once at construction with the internal abort signal, that returns one (the cancel channel)
 * @param {BufferedAsyncMapOptions} [options] same options as `bufferedAsyncMap`; `mode: 'ordered'` drains the inputs one at a time in array order, `mode: 'eagerly-ordered'` pulls them concurrently but still delivers in array order (see [Ordered mode](ADVANCED.md#ordered-mode)); `lookahead` (eagerly-ordered only) is the per-input buffer depth
 * @returns {BufferedAsyncIterableIterator<T>} async iterator with guaranteed `return()`, `throw()` and `[Symbol.asyncDispose]()`
 */
export function mergeIterables (input, options) {
  if (!Array.isArray(input)) throw new TypeError('Expected input to be an array of iterables');

  /** @type {number[]} */
  const factoryIndexes = [];
  for (const [i, item] of input.entries()) {
    if (checkMergeElement(item, `input[${i}]`, true)) factoryIndexes.push(i);
  }

  // Annotated: with a bare `R` in the callback's return union, the generic
  // yieldIterable would otherwise infer R as unknown.
  /** @type {(item: AsyncIterable<T> | (Iterable<T> & object) | ReadonlyArray<T>) => AsyncIterable<T>} */
  const callback = yieldIterable;

  if (factoryIndexes.length === 0) {
    return bufferedAsyncMap(/** @type {ReadonlyArray<AsyncIterable<T> | (Iterable<T> & object) | ReadonlyArray<T>>} */ (input), callback, options);
  }

  // Function elements ride the main input's cancel channel: the array is
  // handed over as a factory, so bufferedAsyncMap calls it once, after it has
  // validated the options, with its internal signal, and each function element
  // is called here, once, in index order, with that same signal. A throw or a
  // non-iterable result fails the construction, and bufferedAsyncMap aborts
  // the signal the earlier elements already received.
  return bufferedAsyncMap((signal) => {
    const resolved = [...input];
    for (const i of factoryIndexes) {
      const produced = /** @type {unknown} */ (Reflect.apply(/** @type {(signal: AbortSignal) => unknown} */ (input[i]), undefined, [signal]));
      checkMergeElement(produced, `input[${i}]()`, false);
      resolved[i] = /** @type {AsyncIterable<T> | (Iterable<T> & object) | ReadonlyArray<T>} */ (produced);
    }
    return /** @type {Array<AsyncIterable<T> | (Iterable<T> & object) | ReadonlyArray<T>>} */ (resolved);
  }, callback, options);
}

/**
 * Eager validation of one mergeIterables element (or a function element's
 * result). Strings are rejected; GetMethod-faithful callability: a nullish
 * Symbol.asyncIterator member falls back to Symbol.iterator (matching
 * for-await), a non-nullish non-callable member is rejected NOW with its
 * index instead of surfacing later as an unbranded consume-time TypeError. A
 * function carrying neither member is a source factory where `allowFactory`.
 *
 * @param {unknown} item
 * @param {string} label
 * @param {boolean} allowFactory
 * @returns {boolean} whether the element is a source factory
 */
function checkMergeElement (item, label, allowFactory) {
  if (isString(item)) {
    throw new TypeError(`Expected ${label} to be an (async) iterable or array — strings are not merged char-by-char, spread the string first if that is intended`);
  }
  // eslint-disable-next-line unicorn/no-null -- `== null` is the nullish guard (GetMethod: null and undefined mean absent)
  const asyncM = item == null ? undefined : /** @type {{ [Symbol.asyncIterator]?: unknown }} */ (item)[Symbol.asyncIterator];
  // eslint-disable-next-line unicorn/no-null -- see above
  if (asyncM != null) {
    if (typeof asyncM === 'function') return false;
  } else {
    // eslint-disable-next-line unicorn/no-null -- see above
    const syncM = item == null ? undefined : /** @type {{ [Symbol.iterator]?: unknown }} */ (item)[Symbol.iterator];
    if (typeof syncM === 'function') return false;
    // eslint-disable-next-line unicorn/no-null -- see above
    if (allowFactory && syncM == null && typeof item === 'function') return true;
  }
  throw new TypeError(`Expected ${label} to have a callable Symbol.asyncIterator or Symbol.iterator`);
}

/**
 * Standalone (non-intersected) iterator type. Built deliberately without
 * `AsyncIterableIterator<R> & ...`: in an intersection the built-in
 * `any`-typed `next`/`return`/`throw` signatures win overload resolution and
 * leak `any` through the param types. The shape below is still structurally
 * assignable to `AsyncIterableIterator<R>` (its method params are `any`).
 *
 * @template R
 * @typedef {{
 *   next(): Promise<IteratorResult<R, undefined>>,
 *   return(value?: any): Promise<IteratorReturnResult<any>>,
 *   throw(err?: any): Promise<IteratorResult<R, undefined>>,
 *   [Symbol.asyncIterator](): BufferedAsyncIterableIterator<R>,
 *   [Symbol.asyncDispose](): Promise<void>,
 * }} BufferedAsyncIterableIterator
 */

/**
 * Options of `bufferedAsyncMap` and `mergeIterables`: a union keyed on `mode`,
 * so the combinations that throw at construction are compile errors too —
 * `errors: 'fail-in-order'` needs an ordered mode (the default is
 * `'unordered'`), `lookahead` needs `mode: 'eagerly-ordered'`. The deprecated
 * boolean `ordered` (false = `'unordered'`, true = `'ordered'`) sits on every
 * member so a spread legacy `{ ordered?: boolean }` bag still type-checks;
 * the last member lets the literal `ordered: true` take `'fail-in-order'`.
 * Passing both `mode` and `ordered` throws, but only at runtime: typing it
 * would break those spreads. Explicit `undefined` means omitted throughout.
 *
 * @typedef {{
 *   bufferSize?: number | undefined,
 *   cleanupTimeout?: number | undefined,
 *   signal?: AbortSignal | undefined,
 *   ordered?: boolean | undefined,
 *   mode?: 'unordered' | undefined,
 *   errors?: 'fail-eventually' | 'fail-fast' | undefined,
 *   lookahead?: undefined,
 * } | {
 *   bufferSize?: number | undefined,
 *   cleanupTimeout?: number | undefined,
 *   signal?: AbortSignal | undefined,
 *   ordered?: boolean | undefined,
 *   mode: 'ordered',
 *   errors?: 'fail-eventually' | 'fail-fast' | 'fail-in-order' | undefined,
 *   lookahead?: undefined,
 * } | {
 *   bufferSize?: number | undefined,
 *   cleanupTimeout?: number | undefined,
 *   signal?: AbortSignal | undefined,
 *   ordered?: boolean | undefined,
 *   mode: 'eagerly-ordered',
 *   errors?: 'fail-eventually' | 'fail-fast' | 'fail-in-order' | undefined,
 *   lookahead?: number | undefined,
 * } | {
 *   bufferSize?: number | undefined,
 *   cleanupTimeout?: number | undefined,
 *   signal?: AbortSignal | undefined,
 *   ordered: true,
 *   mode?: undefined,
 *   errors?: 'fail-eventually' | 'fail-fast' | 'fail-in-order' | undefined,
 *   lookahead?: undefined,
 * }} BufferedAsyncMapOptions
 */

/**
 * Validates and normalizes the options once: `mode` and the deprecated
 * `ordered` collapse into one `mode`, explicit `undefined` counts as omitted,
 * and every rejection names the key(s) at fault and the fix.
 *
 * @param {BufferedAsyncMapOptions | undefined} options
 * @returns {{ bufferSize: number, cleanupTimeout: number | undefined, errorsMode: 'fail-eventually' | 'fail-fast' | 'fail-in-order', externalSignal: AbortSignal | undefined, laneLookahead: number, mode: 'unordered' | 'ordered' | 'eagerly-ordered' }}
 */
function normalizeOptions (options) {
  // Widened: the runtime must reject what the types already forbid.
  /** @type {{ bufferSize?: unknown, cleanupTimeout?: unknown, errors?: unknown, lookahead?: unknown, mode?: unknown, ordered?: unknown, signal?: unknown }} */
  const {
    bufferSize = 6,
    cleanupTimeout,
    errors = 'fail-eventually',
    lookahead,
    mode: rawMode,
    ordered,
    signal,
  } = options || {};

  if (typeof bufferSize !== 'number' || !Number.isInteger(bufferSize) || bufferSize < 1) throw new TypeError('Expected bufferSize to be a positive integer');
  // 2147483647 = Node's TIMEOUT_MAX (2^31-1): setTimeout silently clamps
  // anything above it to 1ms, which would invert the caller's intent — a
  // "wait ~25 days" grace period becoming "abandon cleanup after 1ms".
  if (cleanupTimeout !== undefined && (typeof cleanupTimeout !== 'number' || !Number.isFinite(cleanupTimeout) || cleanupTimeout <= 0 || cleanupTimeout > 2147483647)) {
    throw new TypeError('Expected cleanupTimeout to be a positive number of milliseconds no larger than 2147483647 (2^31-1)');
  }
  if (signal !== undefined && !isInstanceOf(signal, AbortSignal)) throw new TypeError('Expected signal to be an AbortSignal');

  // One source of truth: an agreeing pair becomes a disagreeing one after an
  // edit, and `{ ...defaults, ...userOptions }` can mix the two spellings.
  if (rawMode !== undefined && ordered !== undefined) {
    throw new TypeError('Expected only one of mode and the deprecated ordered option, got both: delete ordered and keep mode');
  }
  if (ordered !== undefined && typeof ordered !== 'boolean') {
    throw new TypeError("Expected the deprecated ordered option to be a boolean: use mode: 'unordered', 'ordered' or 'eagerly-ordered' instead");
  }
  if (rawMode !== undefined && rawMode !== 'unordered' && rawMode !== 'ordered' && rawMode !== 'eagerly-ordered') {
    throw new TypeError("Expected mode to be 'unordered', 'ordered' or 'eagerly-ordered'");
  }
  const mode = rawMode ?? (ordered ? 'ordered' : 'unordered');

  if (errors !== 'fail-eventually' && errors !== 'fail-fast' && errors !== 'fail-in-order') {
    throw new TypeError("Expected errors to be 'fail-eventually', 'fail-fast' or 'fail-in-order'");
  }
  if (errors === 'fail-in-order' && mode === 'unordered') {
    throw new TypeError("Expected errors: 'fail-in-order' to be used with mode: 'ordered' or 'eagerly-ordered' (the default mode is 'unordered', which has no source order to fail in)");
  }

  // Lane buffer depth, eagerly-ordered only: rejected elsewhere rather than
  // silently ignored, since it would do nothing there.
  if (lookahead !== undefined) {
    if (typeof lookahead !== 'number' || !Number.isInteger(lookahead) || lookahead < 1) throw new TypeError('Expected lookahead to be a positive integer');
    if (mode !== 'eagerly-ordered') throw new TypeError("Expected lookahead to be used only with mode: 'eagerly-ordered'");
  }

  return {
    bufferSize,
    cleanupTimeout: /** @type {number | undefined} */ (cleanupTimeout),
    errorsMode: errors,
    externalSignal: /** @type {AbortSignal | undefined} */ (signal),
    laneLookahead: /** @type {number | undefined} */ (lookahead) ?? DEFAULT_LANE_LOOKAHEAD,
    mode,
  };
}

/**
 * Iterates `input` concurrently, applying `callback` to each item with up to
 * `bufferSize` calls in flight. The per-callback `signal` is **always**
 * present (even when no `options.signal` is passed) and aborts on iterator
 * close — `return()`, `throw()`, `Symbol.asyncDispose`, source exhaustion,
 * external abort, the first error observed under `errors: 'fail-fast'`
 * (before anything is pulled), or the consumer reaching an
 * `errors: 'fail-in-order'` failure — so callbacks can fast-path on
 * shutdown. On natural source exhaustion the abort fires
 * during end-of-stream cleanup, after in-flight work has drained — callbacks
 * will NOT observe `aborted === true` mid-flight in that case (pinned by
 * test/per-task-signal.spec.js).
 *
 * Only the callback's direct return value can fan out: a result with a
 * **callable** `Symbol.asyncIterator` member fans out as a nested iterable
 * (GetMethod semantics: one read of the member, nullish or non-callable means
 * the result is a plain value); the method returning a non-object is a
 * stream error, matching `for await`. A promise that resolves to an iterable
 * (an `async` function returning a generator) is delivered as that value,
 * not fanned out: return the iterable itself, or use an async generator.
 *
 * `input` may also be a function `(signal) => iterable` (one carrying neither
 * `Symbol.asyncIterator` nor `Symbol.iterator`): the cancel channel. It is
 * called exactly once, synchronously at construction, with the same internal
 * signal every callback receives, so a live source (a `tail -f`) can end a
 * `next()` blocked on data when the iterator closes. A throw, or a result
 * that is not an iterable, fails the construction (the signal is aborted
 * first, then the error is rethrown).
 *
 * @template T
 * @template R
 * @param {AsyncIterable<T> | (Iterable<T> & object) | ReadonlyArray<T> | ((signal: AbortSignal) => AsyncIterable<T> | (Iterable<T> & object) | ReadonlyArray<T>)} input async iterable, sync iterable or array (strings rejected — spread first if chars are intended), or a function called once at construction with the internal abort signal that returns one
 * @param {(item: T, opts: { signal: AbortSignal }) => (R|PromiseLike<R>|AsyncIterable<R>)} callback async function (a plain function returning a value works too — its result is awaited), or async generator whose values merge into the stream; `signal` is always present
 * @param {BufferedAsyncMapOptions} [options] `bufferSize` (concurrency, default 6), `cleanupTimeout` (ms cap on close-time source cleanup, default unbounded), `mode` (`'unordered'` default: delivered as settled; `'ordered'`: source order, generator callbacks run one at a time; `'eagerly-ordered'`: source order with every callback, generators included, dispatched concurrently — see [Ordered mode](ADVANCED.md#ordered-mode)), `ordered` (deprecated boolean alias of `mode`; never both), `lookahead` (positive integer, `'eagerly-ordered'` only, default 1 — how many values a not-yet-at-head input may buffer ahead of delivery), `signal` (external abort), `errors` (`'fail-eventually'` default: drain then throw; `'fail-fast'`: reject with the first error observed anywhere; `'fail-in-order'`, ordered modes only: deliver the successful prefix, then the earliest failing position's error)
 * @returns {BufferedAsyncIterableIterator<Awaited<R>>} async iterator with guaranteed `return()`, `throw()` and `[Symbol.asyncDispose]()`
 */
export function bufferedAsyncMap (input, callback, options) {
  /** @typedef {Promise<{ bufferPromise: BufferPromise, isSubIterator: boolean, value: R | AsyncIterable<R> | undefined, fromSubIterator?: boolean, done?: boolean, err?: Error | undefined }>} BufferPromise */
  // NOTE: fromSubIterator/done/err exist only on TERMINAL envelopes (the lean
  // value shape never carries them — see the factories); the two factories'
  // second positional booleans mean DIFFERENT things (isSubIterator vs
  // fromSubIterator), hence the inline arg comments at every call site.

  // The `Lane` shape backs `mode: 'eagerly-ordered'` (contract in ADVANCED.md, "Ordered
  // mode"): one lane per in-flight source item, in source order, with a private
  // buffer bounded to `laneLookahead` values so non-head generators dispatch
  // concurrently without unbounded buffering.
  /**
   * @template R
   * @typedef {{
   *   iterator: AsyncIterator<R, void, void> | undefined,
   *   buffer: R[],
   *   pending: Promise<unknown> | undefined,
   *   dispatched: boolean,
   *   done: boolean,
   *   terminalErr: Error | undefined,
   *   phantom: boolean,
   *   position: number,
   * }} Lane
   */

  // The falsy-input guard must precede the member reads below (reading a
  // symbol off null would throw unbranded). Strings are exempted so the
  // empty string reaches the string-specific rejection below instead of
  // masquerading as "no input".
  if (!input && typeof input !== 'string') throw new TypeError('Expected input to be provided');

  // GetMethod semantics, matching for-await's GetIterator(async) exactly:
  // ONE [[Get]] of the member (no `in` probe — a Proxy has/get trap pair can
  // desync presence from value), nullish means absent (fall back to the sync
  // protocol), a non-nullish non-callable member throws, and the CAPTURED
  // method is invoked — so a stateful getter can't swap it between
  // validation and use. String primitives are the one deliberate divergence
  // (rejected; for-await would char-split); a boxed String object passed AS
  // THE INPUT still iterates chars, matching for-await — only mergeIterables
  // ELEMENTS reject boxed strings, where heterogeneous arrays make
  // accidental strings likely.
  const asyncMethod = /** @type {{ [Symbol.asyncIterator]?: unknown }} */ (input)[Symbol.asyncIterator];
  // eslint-disable-next-line unicorn/no-null -- `!= null` is the nullish guard (GetMethod: null and undefined mean absent)
  if (asyncMethod != null && typeof asyncMethod !== 'function') throw new TypeError('Expected the Symbol.asyncIterator member to be a function');

  /** @type {unknown} */
  let syncMethod;
  // The cancel channel: a function carrying NEITHER protocol member (both
  // GetMethod-absent, from the same two reads) is a source factory, called
  // once below with the internal signal. A function with either member keeps
  // its meaning as an iterable, and a non-nullish non-callable member still
  // throws.
  /** @type {((signal: AbortSignal) => unknown) | undefined} */
  let inputFactory;
  if (typeof asyncMethod !== 'function') {
    if (typeof input === 'string') throw new TypeError('Expected asyncIterable to not be a string — spread it first if iterating characters is intended');
    syncMethod = /** @type {{ [Symbol.iterator]?: unknown }} */ (input)[Symbol.iterator];
    // eslint-disable-next-line unicorn/no-null -- `== null` is the nullish guard (GetMethod: null and undefined mean absent)
    if (typeof syncMethod !== 'function' && syncMethod == null && typeof input === 'function') {
      inputFactory = /** @type {(signal: AbortSignal) => unknown} */ (input);
    } else if (typeof syncMethod !== 'function') {
      throw new TypeError('Expected asyncIterable to have a callable Symbol.asyncIterator or Symbol.iterator');
    }
  }

  if (typeof callback !== 'function') throw new TypeError('Expected callback to be a function');

  const {
    bufferSize,
    cleanupTimeout,
    errorsMode,
    externalSignal,
    laneLookahead,
    mode,
  } = normalizeOptions(options);

  // Invocation happens only after every validation above has passed — the
  // captured method (never a re-read of the input) is what gets called. The
  // sync-arm shim re-invokes the captured method too, so the input object is
  // read exactly once, same as for-await. A factory input is opened further
  // down, once the internal signal and its construction-time listeners exist.
  /** @type {AsyncIterator<T, void, void>} */
  let asyncIterator;
  if (!inputFactory) {
    asyncIterator = openSource(input, asyncMethod, syncMethod);
  }

  // The rotation, newest first: joins unshift and the usual leave (the
  // newest) shifts. Storing it newest last (push/pop) was measured and
  // reverted: 12% slower at bufferSize 2048 with one-or-two-value
  // generators, against a 5-7% gain at bufferSize 6.
  /** @type {AsyncIterator<R, void, void>[]} */
  const subIterators = [];

  // Iterators pulled from the rotation because they produced a malformed
  // (non-object) result. They are still nominally open — unlike a rejecting
  // .next(), which closes the iterator per protocol — so markAsEnded must
  // still .return() them; "stop pulling" and "skip cleanup" are separate
  // concerns.
  /** @type {Array<AsyncIterator<T, void, void> | AsyncIterator<R, void, void>>} */
  const pendingCloses = [];

  /**
   * Queues an iterator for cleanup-time .return(). Deduped: a refill can
   * pull from the same iterator again before its first malformed slot is
   * ever raced, and one .return() per iterator is all the protocol allows
   * for. Gated on isDone: once cleanup has started (or run), pendingCloses
   * has already been handed to doCleanup — a late push would either be
   * missed by the in-flight allSettled or leak past the splice.
   *
   * @param {AsyncIterator<T, void, void> | AsyncIterator<R, void, void>} it
   */
  const recordPendingClose = (it) => {
    if (!isDone && !pendingCloses.includes(it)) pendingCloses.push(it);
  };

  // Closes started after doCleanup snapshotted its lists (a close re-entered
  // from a callback result's [Symbol.asyncIterator]()). doCleanup awaits
  // them: no closer resolves before the release (test/return.spec.js).
  /** @type {Array<Promise<unknown>>} */
  const lateCloses = [];
  let lateCloseDrainFinished = false;

  // Every iterator handed to closeIterator, by doCleanup or closeLate —
  // recorded BEFORE any foreign close code runs, so the two can never both
  // close one (test/return.spec.js, "exactly once").
  /** @type {WeakSet<object>} */
  const closedIterators = new WeakSet();

  /**
   * Awaits the late closes batch after batch, until none is left.
   *
   * @returns {Promise<void>}
   */
  const drainLateCloses = async () => {
    while (lateCloses.length > 0) {
      await Promise.allSettled(lateCloses.splice(0));
    }
    lateCloseDrainFinished = true;
  };

  /**
   * @param {AsyncIterator<R, void, void>} iterator
   * @returns {void}
   */
  const closeLate = (iterator) => {
    // It may be one cleanup already holds (a shared iterator, the source
    // itself): one .return() per iterator.
    if (closedIterators.has(iterator)) return;
    closedIterators.add(iterator);
    // allSettled-wrapped at once: no unhandled-rejection window before
    // doCleanup gets to it.
    const close = Promise.allSettled([closeIterator(iterator)]);
    if (!lateCloseDrainFinished) lateCloses.push(close);
  };

  /**
   * For a fan-out callback result that settles once nothing can be delivered
   * (closed, or abort pending). Never materialized — nothing new is acquired —
   * but a result that IS an iterator (callable `next`, possibly already
   * running) is closed so its `finally` runs (test/return.spec.js).
   *
   * @param {unknown} resolved
   * @returns {void}
   */
  const closeHandedOff = (resolved) => {
    try {
      if (isSpecObject(resolved) && typeof (/** @type {{ next?: unknown }} */ (resolved)).next === 'function') {
        closeLate(/** @type {AsyncIterator<R, void, void>} */ (resolved));
      }
    } catch {
      // A throwing `next` getter: not an iterator this can close.
    }
  };

  // The live slots are bufferedPromises[bufferHead..]: a delivered head
  // slot is cleared and bufferHead advances (removeHead, below), so the dead
  // prefix holds only undefined.
  /** @type {Array<BufferPromise | undefined>} */
  const bufferedPromises = [];
  // Unordered only: one handle per slot, index for index with
  // bufferedPromises, captured by the slot's settlement callback. A settled
  // slot's envelope is recorded on its handle, so settlement needs no index:
  // no hash of a fresh promise per slot, no search of the buffer, and an
  // off-head removal renumbers nothing. `index` is only a hint for removing
  // the slot after a parked take: set at the push and by compaction, left
  // stale by an off-head splice, and identity-checked before use.
  /** @typedef {{ index: number, envelope: Awaited<BufferPromise> | undefined }} BufferSlot */
  /** @type {Array<BufferSlot | undefined>} */
  const bufferedSlots = [];

  // What each buffer slot pulls from, index for index with
  // bufferedPromises: the two arrays always have equal length and alignment
  // whenever foreign code can run (both change only in fillOneSlot's insert,
  // nextValue's removal and doCleanup). Ordered modes store the iterator,
  // read by the ordered contiguous insert; unordered stores the iterator's
  // record (below), read by the removal to count the slot out. A parallel
  // array, not a map keyed by the fresh slot promise: hashing a new key per
  // slot was the single largest per-item cost in unordered mode.
  /** @type {Array<AsyncIterator<T>|AsyncIterator<R>|SubRecord|undefined>} */
  const bufferedSources = [];

  // Unordered only: one record per iterator identity, holding how many
  // buffer slots it has in flight (its entries in bufferedSources, kept as
  // a count so the balancing pick never scans the buffer) and its newest
  // step (`tail`, so a slot that targets it while that step is pending
  // chains onto it: one next() at a time). The source has mainRecord, which
  // it keeps when a callback hands it back as its result. Sub-iterators get
  // theirs from recordFor when they join the rotation: subRecords runs index
  // for index with subIterators, carrying `rotations` (how many times the
  // iterator is in it). The hot path never hashes: the pick reads
  // subRecords, a slot carries its record in bufferedSources, a step its
  // closure. The one identity lookup is per fan-out join.
  //
  // subRecordById must be a WeakMap. A slot that chains onto a tail and
  // resolves done without a call leaves that settled tail on the record, and
  // a shared iterable handed out again after leaving the rotation chains onto
  // it, one tick later than a direct step (the differential pins that tick:
  // clearing the tail early diverged 5 and 8 times in 20000 cases). So a
  // record with a stale tail must live exactly as long as its iterator,
  // which a strong map would outlive (the collectability cases with queued
  // steps fail). A record with nothing in flight, no tail and no rotation
  // entry is inert, the same as a fresh one, and is deleted at once: a
  // WeakMap's backing store only shrinks on delete (memory.spec.js measured
  // 2 MB of slot bookkeeping growth without it).
  //
  // A record keeps its `iterator` (the key it deletes itself by) only while
  // it can still become inert through a removal. One left with nothing in
  // flight and no rotation entry but a stale tail is dormant: nextValue's
  // removal drops its `iterator`, and recordFor restores it if the iterator
  // rejoins. A WeakMap value that references its own key is not freed by a
  // scavenge. Keeping the iterator on dormant records made a one-value
  // generator stream 18-22% slower at bufferSize 6 and 64 on Node 22
  // (measured), with fewer but costlier scavenges and full mark-compacts
  // that do not otherwise occur; those GC pauses account for only part of
  // the difference.
  //
  // The invariant is kept by hand at five sites: the fan-out join, the
  // leave in the sub arm, nextValue's removal, closeAbandoned's leave and
  // doCleanup.
  /** @typedef {{ inFlight: number, tail: BufferPromise | undefined, rotations: number, iterator: object | undefined }} SubRecord */
  // Both construction sites keep this key order, for one hidden class.
  /** @type {SubRecord} */
  const mainRecord = { inFlight: 0, tail: undefined, rotations: 0, iterator: undefined };
  /** @type {WeakMap<object, SubRecord>} */
  const subRecordById = new WeakMap();
  /** @type {SubRecord[]} */
  const subRecords = [];
  /**
   * @param {object} iterator
   * @returns {SubRecord}
   */
  const recordFor = (iterator) => {
    if (iterator === /** @type {unknown} */ (asyncIterator)) return mainRecord;
    let record = subRecordById.get(iterator);
    if (record) {
      // A dormant record dropped its iterator (see subRecordById).
      record.iterator = iterator;
    } else {
      record = { inFlight: 0, tail: undefined, rotations: 0, iterator };
      subRecordById.set(iterator, record);
    }
    return record;
  };

  // Fan-out callback results settled into the buffer but not yet taken by
  // the consumer, which materializes them (unordered and ordered modes), and
  // eagerly-ordered results settled past a fail-in-order boundary. Cleanup
  // closes them like a late hand-off: one that is already a running
  // iterator would otherwise never see return() (test/return.spec.js).
  /** @type {Set<unknown>} */
  const unconsumedFanOuts = new Set();

  /**
   * A callback result the dispatch gives up on without materializing it —
   * its classification or its await threw — may still be a running iterator
   * nobody else will close. It is left to cleanup, like a malformed fan-out
   * (another slot may hold the same iterator, and an early close would
   * truncate it), or closed at once if cleanup has already run
   * (test/return.spec.js, test/hostile-results.spec.js). Bounded by the
   * errors mode: an error ends the stream or stops new pulls, so at most
   * the in-flight dispatches are retained.
   *
   * A thenable fan-out whose await SETTLES (to data, or to another iterator)
   * is not retained: nested for-await leaves it open too, holding it would
   * grow the heap per item while the stream is open, and closing it at once
   * truncates any slot or lane that also holds it, earlier or later
   * (test/hostile-results.spec.js, test/memory.spec.js).
   *
   * @param {unknown} callbackResult
   * @returns {void}
   */
  const retainAbandonedFanOut = (callbackResult) => {
    if (isDone) closeHandedOff(callbackResult);
    else unconsumedFanOuts.add(callbackResult);
  };

  /**
   * Whether a callback result fans out (a GetMethod position). The first read
   * of its Symbol.asyncIterator can throw — a callback error — while the
   * result is still a running iterator (callable `next`), so it is retained
   * for cleanup like a malformed fan-out, or closed at once if the read
   * itself closed the stream (test/return.spec.js).
   *
   * @param {unknown} callbackResult
   * @returns {boolean}
   */
  const isFanOut = (callbackResult) => {
    try {
      return isAsyncIterable(callbackResult);
    } catch (err) {
      retainAbandonedFanOut(callbackResult);
      throw err;
    }
  };

  // Unordered delivery: each slot records its envelope on its handle in
  // bufferedSlots as it settles (the ordered modes keep no handles: one
  // per slot cost ordered generator callbacks ~12% at bufferSize 1), and
  // the consumer takes from there. settledCount counts the recorded,
  // untaken envelopes; firstSettled is the slot of the first one recorded
  // since the last take. Never race the buffer per pull: O(bufferSize) per
  // pull, and a reaction left on every still-pending slot
  // (test/memory.spec.js).
  let settledCount = 0;
  /** @type {BufferSlot | undefined} */
  let firstSettled;
  // Where the last take found its slot: a hint for the removal, which
  // checks the slot's identity there before trusting it (only the removal
  // itself and doCleanup move slots, and both run after the take).
  let takenIndex = -1;

  // Index of the first live slot in the parallel arrays (not `head`, which
  // names the head lane in nextValueEager). Written only by removeHead and
  // doCleanup; every index into the arrays is computed and used
  // synchronously, never held across an await or a foreign call (except
  // the unordered removal's hints, takenIndex and a slot's index, which
  // are identity-checked before use).
  let bufferHead = 0;

  // Ordered only: the sub-iterators with a step pending, written by the sub
  // arm alone (added on step, deleted on settle), so the source handed back
  // as a callback result is never confused with its own main-arm pulls.
  // fillOneSlot refuses to fill from the head while it is here: one next()
  // at a time, as for-await (test/basic.spec.js). Per identity, not per
  // rotation entry: an ordered rotation can hold the same iterator twice
  // (the source handed back twice). Unordered keeps this in the record's
  // `tail`; eager lanes serialize their steps per iterator through
  // laneSteppers instead.
  /** @type {WeakSet<object>} */
  const orderedSubSteps = new WeakSet();

  /**
   * Removes the head slot from every parallel array: clears it (so the
   * delivered slot's promise, source and envelope can be collected while
   * the iterator stays open) and advances bufferHead. Once the dead prefix
   * is at least MIN_COMPACT long and at least as long as the live part, the
   * live part is copied down to index 0 and the arrays truncated. Per
   * removal a copy loop loses to shift(), but one copy per at least
   * MIN_COMPACT and at least live-length removals beats a shift() per
   * delivery, increasingly so at large bufferSize.
   *
   * @returns {void}
   */
  const removeHead = () => {
    bufferedPromises[bufferHead] = undefined;
    bufferedSources[bufferHead] = undefined;
    if (mode === 'unordered') bufferedSlots[bufferHead] = undefined;
    bufferHead += 1;
    if (bufferHead >= MIN_COMPACT && bufferHead + bufferHead >= bufferedPromises.length) {
      const live = bufferedPromises.length - bufferHead;
      for (let i = 0; i < live; i++) {
        bufferedPromises[i] = bufferedPromises[bufferHead + i];
        bufferedSources[i] = bufferedSources[bufferHead + i];
        if (mode === 'unordered') {
          const slot = /** @type {BufferSlot} */ (bufferedSlots[bufferHead + i]);
          slot.index = i;
          bufferedSlots[i] = slot;
        }
      }
      bufferedPromises.length = live;
      bufferedSources.length = live;
      if (mode === 'unordered') bufferedSlots.length = live;
      bufferHead = 0;
    }
  };

  /**
   * The pick a race over the buffer would make. Of the slots already
   * settled, the earliest in the buffer; after a park, the first to settle.
   * A pull parks only when nothing is recorded, and every take clears
   * firstSettled, so at a park firstSettled is undefined and the first
   * settle after it sets it: settlement order, which is what the earlier
   * Map's insertion order gave. The buffer-order scan reads the same
   * envelopes the Map lookup per bufferedPromises entry did. A parked take
   * leaves its slot's index hint for the removal.
   *
   * @param {boolean} earliestInBuffer whether to take the settled slot earliest in the buffer, rather than the first that settled
   * @returns {Awaited<BufferPromise> | undefined}
   */
  const takeSettledSlot = (earliestInBuffer) => {
    if (settledCount === 0) return;

    /** @type {Awaited<BufferPromise> | undefined} */
    let envelope;

    if (earliestInBuffer) {
      for (let i = bufferHead; i < bufferedSlots.length; i++) {
        const slot = /** @type {BufferSlot} */ (bufferedSlots[i]);
        envelope = slot.envelope;
        if (envelope) {
          // Cleared at once: the removal that follows can be skipped by the
          // abort exit, which always closes.
          slot.envelope = undefined;
          takenIndex = i;
          break;
        }
      }
    } else if (firstSettled) {
      envelope = firstSettled.envelope;
      firstSettled.envelope = undefined;
      takenIndex = firstSettled.index;
    }

    firstSettled = undefined;
    if (envelope) settledCount -= 1;

    return envelope;
  };

  /**
   * @param {Awaited<BufferPromise>} envelope
   * @param {BufferSlot} slot
   * @returns {void}
   */
  const slotSettled = (envelope, slot) => {
    // After close nothing is delivered, so nothing is recorded (or retained).
    if (isDone) return;
    // While open, a slot is removed only after its envelope was taken, so a
    // settling slot is always still in the buffer.
    slot.envelope = envelope;
    settledCount += 1;
    if (firstSettled === undefined) firstSettled = slot;
    // Wakes a parked unordered pull (a no-op between pulls). That consumer
    // re-reads the recorded envelopes and ignores the park's value.
    currentPark?.resolve(ABORT_SENTINEL);
  };

  // `mode: 'eagerly-ordered'` delivery structure — one lane per in-flight source item,
  // in source order (lanes[0] is the delivery head). Empty (and untouched) in
  // the ordered/unordered modes; doCleanup still iterates it to .return() any
  // live lane iterators, which is a no-op when it is empty.
  /** @type {Lane<R>[]} */
  const lanes = [];

  // One callback-returned iterator can back several lanes (a callback
  // handing out one shared paginator). for-await never overlaps next()
  // calls, and nested for-await drains it under the earliest item first, so
  // only the earliest-position live lane holding an iterator steps it
  // (laneSteppers); later holders wait in position order (laneStepWaiters,
  // populated only when shared) and take over as it lets go. Both are
  // emptied on every exit — a caller can hold the iterator for good, and
  // must not retain lanes through it (test/eager.spec.js, "one iterator
  // returned for several items").
  /** @type {WeakMap<AsyncIterator<R, void, void>, Lane<R>>} */
  const laneSteppers = new WeakMap();
  /** @type {WeakMap<AsyncIterator<R, void, void>, Lane<R>[]>} */
  const laneStepWaiters = new WeakMap();
  /** @type {Map<AsyncIterator<R, void, void>, Set<Lane<R>>>} */
  const laneHolders = new Map();

  /**
   * @param {Lane<R>} lane
   * @param {AsyncIterator<R, void, void>} iterator
   * @returns {void}
   */
  const trackLaneIterator = (lane, iterator) => {
    let holders = laneHolders.get(iterator);
    if (!holders) {
      holders = new Set();
      laneHolders.set(iterator, holders);
    }
    holders.add(lane);
  };

  /**
   * @param {Lane<R>} lane
   * @returns {void}
   */
  const untrackLaneIterator = (lane) => {
    const { iterator } = lane;
    if (!iterator) return;
    const holders = laneHolders.get(iterator);
    holders?.delete(lane);
    if (holders?.size === 0) laneHolders.delete(iterator);
  };

  /** @type {boolean} */
  let mainReturnedDone;

  // errors: 'fail-in-order' state, set by observeError. Admission (pulling
  // new source items) stops at the first observed failure; `failBoundary`
  // is the earliest failed source position: in-flight pulls past it are not
  // dispatched and eagerly-ordered lanes past it are no longer stepped. Both
  // are producer-side only: nothing aborts until the consumer reaches the
  // boundary.
  let admissionClosed = false;
  let failBoundary = Number.POSITIVE_INFINITY;
  let nextLanePosition = 0;
  // fillOneSlot's main-source pulls, numbered like the lanes.
  let nextPullPosition = 0;

  /** @type {boolean} */
  let isDone;

  /** @type {Error[]} */
  const capturedErrors = [];

  // Internal controller, minted unconditionally regardless of whether
  // options.signal or errors:'fail-fast' are used. The per-callback `signal`
  // contract (README "Cancellation" + CLAUDE.md) requires it: a `for await
  // … break` desugars to iterator.return() → markAsEnded() →
  // internalAbortController.abort(), which is what wakes a parked
  // nextValue() and lets in-flight callbacks observe signal.aborted=true.
  // Don't try to lazify this — the per-callback signal tests in
  // test/per-task-signal.spec.js (and test/abort.spec.js for the parallel
  // return()+abort case) pin the no-options case.
  const internalAbortController = new AbortController();
  // AbortController#signal is a native accessor — read it once here rather
  // than once per dispatched item at the two callback-dispatch sites.
  const internalSignal = internalAbortController.signal;

  /** @type {{ reason: unknown, delivered: boolean } | undefined} */
  let abortReason;

  /**
   * The producer stop-set, shared by every site that starts a new pull —
   * fillQueue, admitLanes and pumpLane (a lane step IS a pull), plus the
   * consumer-side forfeit in nextValueEager that mirrors pumpLane's refusal.
   * One predicate so a future stop condition cannot be added to one pull
   * loop and missed in another (that drift has produced real bugs on the
   * eager gate twice). Per-site extras stay inline at their call sites:
   * mainReturnedDone and fail-in-order's admissionClosed stop only source
   * pulls, failBoundary only dispatching in-flight pulls past it and lane
   * steps, and lane-local state. Neither
   * fail-in-order extra belongs here: the positions before the boundary
   * must keep progressing (in the ordered mode, the head generator).
   *
   * @returns {boolean}
   */
  // subIteratorFromResolved's re-check between the member read and the call.
  const closingOrAborting = () => isDone || abortReason !== undefined;

  const stopPulling = () => isDone || abortReason !== undefined || capturedErrors.length > 0;

  /**
   * Single writer for the abort pairing: records the consumer-facing
   * abortReason (first writer wins) and aborts the internal controller with
   * the same reason — keeping the per-callback signal's reason and the
   * consumer-facing rejection from ever diverging. Every abort source
   * (pre-aborted signal, external abort, first fail-fast error) goes
   * through here.
   *
   * @param {unknown} reason
   * @returns {{ reason: unknown, delivered: boolean }} the winning record
   */
  const requestConsumerAbort = (reason) => {
    if (!abortReason) {
      abortReason = { reason, delivered: false };
    }
    if (!internalSignal.aborted) {
      internalAbortController.abort(reason);
    }
    return abortReason;
  };

  /**
   * The one fail-fast writer, called where the producer first observes an
   * error: a source pull, a callback, a sub-iterator or lane step, or (on the
   * consumer side, where the fan-out is materialized) a malformed iterable.
   * Commits through requestConsumerAbort, so the existing abort machinery
   * does the rest: the parked pull wakes, sibling signals abort, nothing new
   * is pulled or dispatched, undelivered values are discarded at cleanup,
   * and the error is delivered exactly once, then done. The first committed
   * reason wins, an external abort included; after close it is a no-op.
   *
   * It runs foreign abort listeners synchronously, which can close the
   * iterator, so each site calls it LAST, after its own bookkeeping
   * (recordPendingClose is isDone-gated).
   *
   * @param {Error} err
   * @returns {void}
   */
  const commitFailFast = (err) => {
    if (errorsMode === 'fail-fast' && !isDone && !abortReason) requestConsumerAbort(err);
  };

  /**
   * Every producer-side error observation goes through here (same sites,
   * same call-it-last rule as commitFailFast): fail-fast commits;
   * fail-in-order closes admission and moves the boundary to the earliest
   * failed source position (a lane's, or a main-source pull's). The error
   * itself is still delivered in source order, at the head, by
   * handleStreamError.
   *
   * @param {Error} err
   * @param {number} [position] the failed source position: a lane's, a main-source pull's, or -Infinity for the ordered head generator (before every pending pull)
   * @returns {void}
   */
  const observeError = (err, position = Number.POSITIVE_INFINITY) => {
    if (errorsMode === 'fail-fast') {
      commitFailFast(err);
    } else if (errorsMode === 'fail-in-order' && !isDone && !abortReason) {
      admissionClosed = true;
      if (position < failBoundary) failBoundary = position;
    }
  };

  /**
   * Closes the callback-returned iterators that will never be stepped again,
   * each as soon as no step is in flight on it, instead of at the end of the
   * drain: a generator holding a resource (a lock) across a `yield` would
   * otherwise keep it while the drain waits on a step that needs it
   * (test/errors-fail-eventually.spec.js). Two cases:
   *
   * - After a fail-eventually capture nothing is stepped again, so every
   *   holder of an iterator is abandoned together. Unordered and
   *   eagerly-ordered only: mode 'ordered' steps just the head generator,
   *   which a capture finds ended or failed, and joins later ones unstarted,
   *   leaving them to cleanup, in the close order it always had.
   * - Eagerly-ordered lanes past a fail-in-order boundary, once every lane up
   *   to the boundary has dispatched and none of them holds the iterator: an
   *   unsettled callback there may still resolve to it, and an earlier lane
   *   still steps it (test/errors-fail-in-order.spec.js).
   *
   * Never a return() queued behind a pending step. The source is skipped
   * even when a callback handed it back: its own pulls are not tracked per
   * holder. Each close goes through closeLate, so cleanup awaits it and no
   * iterator sees a second return(); its errors are swallowed like every
   * late close's (only cleanup's own batch can surface one). All bookkeeping is done before the first foreign return(), so
   * call it last at each site.
   *
   * @param {AsyncIterator<R, void, void>} [changedIterator]
   * @returns {void}
   */
  const closeAbandoned = (changedIterator) => {
    if (isDone || abortReason) return;
    const captured = capturedErrors.length > 0;
    if (!captured && failBoundary === Number.POSITIVE_INFINITY) return;

    // A Set: one iterator can sit in subIterators, or in lanes, more than once.
    /** @type {Set<AsyncIterator<R, void, void>>} */
    const abandoned = new Set();

    if (mode === 'eagerly-ordered') {
      if (!captured) {
        for (const lane of lanes) {
          if (lane.position > failBoundary) break;
          if (!lane.dispatched) return;
        }
      }
      const candidates = changedIterator
        ? [changedIterator]
        : [...laneHolders.keys()];
      for (const iterator of candidates) {
        const holders = laneHolders.get(iterator);
        if (!holders) continue;
        let free = iterator !== /** @type {unknown} */ (asyncIterator);
        for (const lane of holders) {
          if (lane.pending || (!captured && lane.position <= failBoundary)) {
            free = false;
            break;
          }
        }
        if (free) abandoned.add(iterator);
      }
      if (abandoned.size === 0) return;
      for (const iterator of abandoned) {
        const holders = laneHolders.get(iterator);
        if (!holders) continue;
        for (const lane of holders) {
          untrackLaneIterator(lane);
          lane.iterator = undefined;
          lane.done = true;
        }
        laneSteppers.delete(iterator);
        laneStepWaiters.delete(iterator);
      }
    } else if (captured && mode === 'unordered') {
      // A record's tail is its iterator's step in flight; the source's own
      // record is mainRecord. Collected newest first (subIterators' own
      // order), then compacted with subRecords, index for index.
      // eslint-disable-next-line unicorn/no-for-loop -- reads two aligned arrays at one index
      for (let i = 0; i < subIterators.length; i++) {
        const record = /** @type {SubRecord} */ (subRecords[i]);
        if (record !== mainRecord && record.tail === undefined) abandoned.add(/** @type {AsyncIterator<R, void, void>} */ (subIterators[i]));
      }
      if (abandoned.size === 0) return;
      let kept = 0;
      for (let i = 0; i < subIterators.length; i++) {
        const iterator = /** @type {AsyncIterator<R, void, void>} */ (subIterators[i]);
        const record = /** @type {SubRecord} */ (subRecords[i]);
        if (abandoned.has(iterator)) {
          record.rotations -= 1;
          // Inert now (see subRecordById): it leaves the WeakMap.
          if (record.rotations === 0 && record.inFlight === 0) subRecordById.delete(iterator);
        } else {
          subIterators[kept] = iterator;
          subRecords[kept] = record;
          kept++;
        }
      }
      subIterators.length = kept;
      subRecords.length = kept;
    }

    // Not stopped by a close one of these re-enters: they have left the
    // lists cleanup snapshots, and closeLate hands each to it.
    for (const iterator of abandoned) closeLate(iterator);
  };

  if (externalSignal) {
    // AbortSignal.reason is typed `any` in the DOM lib; widen it to `unknown`
    // locally so callers don't inherit the `any` (and so type-coverage stays
    // honest — a JSDoc cast on each property read doesn't move the needle).
    /** @type {Omit<AbortSignal, 'reason'> & { reason: unknown }} */
    const safeSignal = externalSignal;
    if (safeSignal.aborted) {
      requestConsumerAbort(safeSignal.reason);
    } else {
      // `signal:` ties the listener's lifetime to the internal controller,
      // which markAsEnded always aborts — so a closed iterator detaches from
      // the (possibly long-lived) external signal instead of retaining this
      // closure (and transitively the whole state machine) until the external
      // signal fires or is GC'd. On external abort the listener runs first,
      // then the internal abort it triggers retires it — same net effect.
      safeSignal.addEventListener('abort', () => {
        // Belt-and-braces: the `signal:` option below already detaches this
        // listener when the internal controller aborts (which every close
        // path does, synchronously with setting isDone), so this guard is
        // believed unreachable — kept as a cheap invariant assertion should
        // the detach mechanism ever change.
        if (isDone) return;
        requestConsumerAbort(safeSignal.reason);
      }, { once: true, signal: internalSignal });
    }
  }

  // What a park resolves to: distinguishes "woken" from a buffered promise's
  // envelope in the ordered and eager races. (The unordered consumer ignores
  // it and re-reads the recorded envelopes.)
  const ABORT_SENTINEL = Symbol('abort');

  // Per-pull "park": nextValue() creates a fresh deferred each pull and waits
  // on it (ordered: raced against the head slot), so an abort can wake a parked pull
  // even when no buffered promise will ever settle. It is deliberately NOT a
  // single long-lived promise — racing the same never-settling promise on
  // every pull leaves a PromiseReaction on it per item, which accumulates
  // until it finally settles at iterator close (the documented
  // nodejs/node#51452 retention pattern). Per-pull parks are collectable, so
  // nothing accumulates. The single construction-time listener below resolves
  // whichever park is currently waiting (read at fire time via the mutable
  // `currentPark`); internalAbortController aborts at most once, so one
  // listener suffices. If the signal is already aborted (pre-aborted external
  // signal) the listener never fires — fine, because nextValue()'s pre-race
  // `abortReason` check routes to deliverAbort() before it reaches the race.
  /** @type {{ resolve: (value: typeof ABORT_SENTINEL) => void } | undefined} */
  let currentPark;

  internalSignal.addEventListener(
    'abort',
    () => currentPark?.resolve(ABORT_SENTINEL),
    { once: true }
  );

  if (inputFactory) {
    // The cancel channel: called exactly once, after both construction-time
    // listeners (so the library's own listeners run before any the factory
    // adds), with the signal every callback receives — already aborted when
    // options.signal was. A throw here, or a result that is not an iterable,
    // fails the construction: the internal controller is aborted first, so
    // whatever the factory wired to the signal (and the external-signal
    // linkage above) is released, then the error is rethrown.
    try {
      const produced = /** @type {unknown} */ (Reflect.apply(inputFactory, undefined, [internalSignal]));
      if (typeof produced === 'string') throw new TypeError('Expected the input function to not return a string — spread it first if iterating characters is intended');
      // eslint-disable-next-line unicorn/no-null -- `== null` guards the member reads below
      const producedAsyncMethod = produced == null ? undefined : /** @type {{ [Symbol.asyncIterator]?: unknown }} */ (produced)[Symbol.asyncIterator];
      /** @type {unknown} */
      let producedSyncMethod;
      if (typeof producedAsyncMethod !== 'function') {
        // eslint-disable-next-line unicorn/no-null -- GetMethod: a non-nullish non-callable member is not absent
        producedSyncMethod = producedAsyncMethod != null || produced == null ? undefined : /** @type {{ [Symbol.iterator]?: unknown }} */ (produced)[Symbol.iterator];
        if (typeof producedSyncMethod !== 'function') {
          throw new TypeError('Expected the input function to return an async iterable, iterable or array (synchronously: not a promise)');
        }
      }
      asyncIterator = openSource(produced, producedAsyncMethod, producedSyncMethod);
    } catch (err) {
      internalAbortController.abort(err);
      throw err;
    }
  }

  // The return() error a plain consumer close surfaces, set by doCleanup
  // and read by markAsEnded for the first closer only. Carried out of band
  // so cleanupPromise itself never rejects: later closers and pulls await it.
  /** @type {{ error: unknown } | undefined} */
  let cleanupError;

  /**
   * The cleanup body: runs exactly once, launched by the first closer. It
   * cannot reject (allSettled + splices), so awaiting it is always safe.
   * The first `return()` error of its own batch goes to `cleanupError`
   * instead (see markAsEnded for who surfaces it).
   * Fires `internalAbortController.abort()` synchronously — this is what
   * wakes a parked nextValue() and signals in-flight callbacks via the
   * per-task signal.
   *
   * @returns {Promise<void>}
   */
  const doCleanup = async () => {
    if (!internalSignal.aborted) {
      // Deliberately WITHOUT abortReason and without a reason arg: a plain
      // close has no consumer-facing reason to deliver. requestConsumerAbort
      // is the single writer for the reason-paired abort; this bare abort is
      // its one intentional exception (the pairing invariant is
      // one-directional: abortReason ⇒ aborted, never the converse).
      internalAbortController.abort();
    }

    // Live eagerly-ordered lane iterators are owed a .return() too. One
    // may also sit in pendingCloses (a malformed lane result records it
    // there); the Set below is what dedupes that overlap — same as every
    // other pair of lists it unions.
    /** @type {Array<AsyncIterator<R, void, void>>} */
    const laneIterators = [];
    for (const lane of lanes) {
      if (lane.iterator) {
        laneIterators.push(lane.iterator);
        laneSteppers.delete(lane.iterator);
        laneStepWaiters.delete(lane.iterator);
      }
    }

    // allSettled keeps cleanup going even if one return() rejects, so every
    // iterator is still closed and the buffers cleared. The first error in
    // close order is kept in cleanupError, which only a plain first closer
    // surfaces: an abort or committed error being delivered is never masked.
    // closeIterator is async, so a sync-throwing .return getter or body
    // becomes a promise rejection that allSettled settles.
    const toClose = [...new Set([
      // Ensure the main iterators are completed
      ...(mainReturnedDone ? [] : [asyncIterator]),
      ...subIterators,
      ...laneIterators,
      // Iterators dropped from the rotation for malformed results but
      // never closed — still owed a .return()
      ...pendingCloses,
      // The Set dedupes an iterator reachable through more than one list
      // (e.g. one shared iterable returned for two items) so its .return()
      // runs exactly once — the same contract the pendingCloses path pins.
    ])].filter(item =>
      // ...and one already closed by closeLate before cleanup (a live
      // iterator handed off again under a pending abort) is not closed
      // twice (test/return.spec.js).
      !closedIterators.has(item)
    );
    for (const item of toClose) closedIterators.add(item);
    // The close order errors are ranked in, snapshotted with toClose:
    // subIterators is newest first; lanes are in source order, so reversed.
    const closeOrder = [...subIterators, ...laneIterators.toReversed(), ...pendingCloses];
    // After the add above, so an iterator held both ways is closed once.
    for (const value of unconsumedFanOuts) closeHandedOff(value);
    unconsumedFanOuts.clear();

    /** @type {PromiseSettledResult<void>[] | undefined} */
    let closeResults;
    const cleanup = Promise.allSettled(toClose.map(item => closeIterator(item)))
      // Then the late closes, which register while the closes above are
      // pending (a callback settling to an iterator after the close), in
      // batches until none is left: one registered while an earlier batch
      // is pending is awaited too (test/return.spec.js). A .then, not an
      // await, to keep the close's tick count unchanged when none is late.
      // The late closes' own errors are swallowed: they are never surfaced.
      .then(results => {
        closeResults = results;
        return drainLateCloses();
      });

    // If the caller opted into a cleanup deadline, race it. A source stuck
    // in a hung await would otherwise queue .return() behind the hung
    // .next() and never settle — hanging the consumer-facing close /
    // abort forever. The timer is cleared once the race settles so a prompt
    // cleanup doesn't leave a pending setTimeout keeping the event loop
    // alive for the rest of the (possibly long) cleanupTimeout window.
    let timedOut = false;
    if (cleanupTimeout === undefined) {
      await cleanup;
    } else {
      /** @type {(value: void) => void} */
      let fireTimeout;
      const timeout = new Promise(resolve => { fireTimeout = resolve; });
      const timer = setTimeout(() => {
        timedOut = true;
        fireTimeout();
      }, cleanupTimeout);
      try {
        await Promise.race([cleanup, timeout]);
      } finally {
        clearTimeout(timer);
      }
    }

    // A close cut short by the timeout surfaces nothing.
    if (!timedOut && closeResults) {
      cleanupError = firstCloseError(toClose, closeResults, closeOrder);
    }

    bufferedPromises.splice(0);
    bufferedSources.splice(0);
    bufferedSlots.splice(0);
    bufferHead = 0;
    settledCount = 0;
    firstSettled = undefined;
    // Nothing is picked after cleanup. Sub records keep their state and go
    // with their iterators (subRecordById is weak), as their tails did
    // before the records existed.
    mainRecord.inFlight = 0;
    for (const record of subRecords) record.rotations = 0;
    subIterators.splice(0);
    subRecords.splice(0);
    pendingCloses.splice(0);
    laneHolders.clear();
    lanes.splice(0);
  };

  /**
   * The first `return()` rejection of cleanup's batch in close order, the
   * order nested for-await closes in (and IteratorCloseAll's first error):
   * callback-returned iterators newest first, the source last. Ranked only:
   * the calls themselves were made in `toClose` order.
   *
   * @param {Array<AsyncIterator<T, void, void> | AsyncIterator<R, void, void>>} closed
   * @param {PromiseSettledResult<void>[]} results
   * @param {Array<AsyncIterator<T, void, void> | AsyncIterator<R, void, void>>} closeOrder callback-returned iterators newest first
   * @returns {{ error: unknown } | undefined}
   */
  const firstCloseError = (closed, results, closeOrder) => {
    if (!results.some(result => result.status === 'rejected')) return;
    /** @type {Map<unknown, number>} */
    const rank = new Map();
    // The source, which pendingCloses or a callback may also hold, is last.
    for (const iterator of closeOrder) {
      if (iterator !== /** @type {unknown} */ (asyncIterator) && !rank.has(iterator)) rank.set(iterator, rank.size);
    }
    /** @type {{ error: unknown } | undefined} */
    let first;
    let firstRank = Number.POSITIVE_INFINITY;
    for (const [i, result] of results.entries()) {
      if (result.status !== 'rejected') continue;
      const itemRank = rank.get(closed[i]) ?? rank.size;
      if (first === undefined || itemRank < firstRank) {
        first = { error: result.reason };
        firstRank = itemRank;
      }
    }
    return first;
  };

  /** @type {Promise<void> | undefined} */
  let cleanupPromise;

  /**
   * Single cleanup path. Called from `return()`, `throw()`,
   * `Symbol.asyncDispose`, source exhaustion, and abort delivery.
   *
   * Await-idempotent, matching native AsyncGenerator's request queue: the
   * first closer launches doCleanup() and EVERY closer — including later
   * ones that find isDone already set — awaits the same cleanupPromise
   * before resolving. A second closer must not resolve `{ done: true }`
   * while the source's `finally` is still running (the cross-task
   * return()-while-parked case), or `await using` scopes would exit before
   * cleanup settled.
   *
   * The captured fail-eventually errors throw only for the FIRST closer
   * that asked for them (`throwAnyError`) — a later markAsEnded(true) after
   * the drain-throw (or after a swallowing return()) stays `{ done: true }`,
   * preserving "reject exactly once, then done forever".
   *
   * A cleanup `return()` error (doCleanup's `cleanupError`) rejects only the
   * FIRST closer, and only a plain consumer close (`surfaceCleanupError`:
   * `return()` and dispose; never `throw()`, a drain or an abort delivery)
   * with nothing else being delivered: no abort taken or pending, the
   * external signal not aborted (a user listener registered before ours
   * runs before requestConsumerAbort), no committed error and no captured
   * one. Snapshotted at entry, before doCleanup's internal abort runs
   * foreign listeners. ForIn/OfBodyEvaluation parity: a plain break rejects
   * with the return() error, a pending completion keeps its own.
   *
   * cleanupPromise is published BEFORE doCleanup() runs: doCleanup calls
   * foreign code synchronously (abort listeners, .return()), and a close
   * re-entered from there must await the same cleanup, not `undefined`
   * (test/return.spec.js, "reentrant close"). A hook that awaits its own
   * close never settles, as with a native generator; `cleanupTimeout` is the
   * escape hatch.
   *
   * @param {boolean} [throwAnyError]
   * @param {boolean} [surfaceCleanupError]
   * @returns {Promise<IteratorReturnResult<undefined>>}
   */
  const markAsEnded = async (throwAnyError, surfaceCleanupError) => {
    const firstCloser = !isDone;
    const surfaces = firstCloser &&
      surfaceCleanupError === true &&
      !abortReason &&
      !externalSignal?.aborted &&
      capturedErrors.length === 0;

    if (firstCloser) {
      isDone = true;
      /** @type {PromiseWithResolvers<void>} */
      const cleanupDeferred = Promise.withResolvers();
      cleanupPromise = cleanupDeferred.promise;
      // Still launched synchronously, but after the assignment.
      cleanupDeferred.resolve(doCleanup());
    }

    await cleanupPromise;

    if (surfaces && cleanupError) throw cleanupError.error;

    if (firstCloser && throwAnyError && capturedErrors.length > 0) {
      throw capturedErrors.length === 1
        ? capturedErrors[0]
        : new AggregateError(capturedErrors, 'Multiple errors in bufferedAsyncMap');
    }

    return { done: true, value: undefined };
  };

  // The two envelope shapes every buffer slot resolves to, each with a
  // single construction site so its V8 hidden class is structural, not
  // comment-enforced. The value shape is deliberately lean — the consumer's
  // hot path only reads isSubIterator/value, so it stays the 3-field object
  // it always was (bufferSize-scaling benches regress by double digits (~12-17%) if the hot
  // literal grows to carry the terminal-only fields). The terminal shape
  // carries the drain bookkeeping (fromSubIterator/done/err). Two stable
  // maps keep nextValue's property loads cheaply polymorphic. Envelopes
  // never reject: the pipeline below catches rejections, sync throws and
  // malformed results alike, which is what makes nextValue's Promise.race
  // reject-proof and lets markAsEnded splice pending slots without creating
  // unhandled rejections.

  /**
   * @param {BufferPromise} bufferPromise
   * @param {boolean} isSubIterator
   * @param {R | AsyncIterable<R>} value
   * @returns {Awaited<BufferPromise>}
   */
  // eslint-disable-next-line unicorn/consistent-function-scoping
  const valueEnvelope = (bufferPromise, isSubIterator, value) =>
    ({ bufferPromise, isSubIterator, value });

  /**
   * Terminal slot: `done` and/or `err`. All fields set (explicitly
   * `undefined` when absent) for one shared hidden class across the done,
   * error and malformed arms.
   *
   * @param {BufferPromise} bufferPromise
   * @param {boolean} fromSubIterator
   * @param {Error} [err]
   * @returns {Awaited<BufferPromise>}
   */
  const terminalEnvelope = (bufferPromise, fromSubIterator, err) =>
    ({ bufferPromise, isSubIterator: false, value: undefined, fromSubIterator, done: true, err });

  // Producer: pulls from source up to bufferSize, dispatches via callback,
  // pushes the wrapped promise into bufferedPromises. In `mode: 'ordered'`
  // it always feeds from the newest sub-iterator (subIterators[0]);
  // unordered, it picks the least-targeted iterator (by in-flight
  // counters) to prevent starvation — but only once a sub-iterator actually
  // exists, since with none there is nothing to balance and the main
  // iterator is the only source.
  //
  // Iterative on purpose: the refill was previously a tail self-recursion,
  // which put O(bufferSize) frames on the stack during the construction-time
  // fill — RangeError at bufferSize ≈7000 on stock Node, while validation
  // happily accepts any positive integer.
  const fillQueue = () => {
    while (bufferedPromises.length - bufferHead < bufferSize) {
      if (stopPulling()) {
        // A fan-out materialized after a capture is never stepped.
        closeAbandoned();
        return;
      }

      if (!fillOneSlot()) return;
    }
  };

  /**
   * @returns {boolean} whether a slot was filled — `false` when the pick fell through to an already-exhausted main iterator (nothing left to pull; the buffered slots drain on their own)
   */
  const fillOneSlot = () => {
    /** @type {AsyncIterator<R, void, void>|undefined} */
    let currentSubIterator;
    // The picked iterator's record (unordered only).
    /** @type {SubRecord} */
    let record = mainRecord;

    if (mode === 'ordered' || subIterators.length === 0) {
      currentSubIterator = mode === 'ordered' ? subIterators[0] : undefined;
      // Ordered feeds from one sub-iterator, one step at a time, as for-await
      // does: no new slot while its step is pending (consuming the settled
      // value refills). Not a chain like unordered's: once the source has
      // reported done, the buffer has free slots, and chaining would fill
      // all of them with steps of one iterator, mostly past its end
      // (test/basic.spec.js, "one next() at a time").
      if (currentSubIterator && orderedSubSteps.has(currentSubIterator)) return false;
    } else {
      // The least-targeted iterator: sub-iterators in stack order, then the
      // main iterator unless it is done. One with nothing in flight wins at
      // once; otherwise the first with the strictly smallest count.
      let pick = -1;
      let least = Number.POSITIVE_INFINITY;

      // eslint-disable-next-line unicorn/no-for-loop -- the pick needs the index, and entries() allocates per step on the hot path
      for (let i = 0; i < subRecords.length; i++) {
        const count = /** @type {SubRecord} */ (subRecords[i]).inFlight;
        if (count < least) {
          least = count;
          pick = i;
          if (count === 0) break;
        }
      }

      // The main iterator wins only with strictly fewer slots in flight, and
      // is then pulled through the main arm (currentSubIterator stays
      // undefined). A source handed back as a callback result shares
      // mainRecord and sits in subRecords: when it has the least in-flight
      // count, this branch picks that rotation entry and pulls it through the
      // sub arm, serialised by the record's tail.
      if (least === 0 || mainReturnedDone || mainRecord.inFlight >= least) {
        currentSubIterator = subIterators[pick];
        record = /** @type {SubRecord} */ (subRecords[pick]);
      }
    }

    // Once the source has reported done, never pull it again — native
    // for-await makes no post-done next() calls, and a defensive source may
    // throw (spurious errors), hang, or in fail-fast mode have its spurious
    // error win the race against a slow in-flight value and drop it.
    // Sub-iterators need no such guard: a done sub leaves the rotation in
    // its own classification arm.
    if (!currentSubIterator && (mainReturnedDone || admissionClosed)) return false;

    // A sync-throwing .next() must flow through the same envelope path as a
    // rejecting one — safeStep's try/catch normalizes both into the
    // ERR-tagged catch-envelope before the classification handler runs.
    //
    // Handler order: isSpecObject (next() may resolve to a primitive), then
    // the WeakSet brand, then done.
    /** @type {BufferPromise} */
    let bufferPromise;

    if (currentSubIterator) {
      const subIterator = currentSubIterator;
      const subRecord = record;
      // Ordered refused above while a step is pending, so only unordered chains.
      const previousStep = mode === 'unordered' ? subRecord.tail : undefined;

      /** @type {Parameters<typeof safeStep<R, Awaited<BufferPromise>>>[2]} */
      const onSubResult = result => {
        if (subRecord.tail === bufferPromise) subRecord.tail = undefined;
        // Ordered: this was the iterator's one pending step (the refusal).
        if (mode === 'ordered') orderedSubSteps.delete(subIterator);

        // Classification: 0 = value, 1 = malformed/unreadable (iterator
        // still nominally open — owed a cleanup-time .return()), 2 =
        // rejected next() (closed per protocol), 3 = done.
        let kind = 0;
        /** @type {Error | undefined} */
        let stepErr;
        /** @type {R | undefined} */
        let stepValue;

        // The try contains ONLY the foreign-object reads: the done/value
        // property loads can hit Proxy get-traps or throwing
        // getters, and a throw here would otherwise reject bufferPromise —
        // breaking the "envelopes never reject" invariant. All bookkeeping
        // stays outside so a throw cannot leave it half-applied.
        // KEEP IN SYNC with the twin classification in the main arm below.
        try {
          if (!isSpecObject(result)) {
            kind = 1;
            stepErr = new TypeError('Expected sub-iterator next() result to be an object');
          } else {
            // Brand check: the WeakSet alone (see errEnvelopes). A spoofed tag
            // falls through to the done/value reads, as it does for for-await.
            if (errEnvelopes.has(result)) {
              kind = 2;
              stepErr = /** @type {{ [ERR]: Error }} */ (result)[ERR];
            } else {
              const step = /** @type {IteratorResult<R, void>} */ (result);
              if (step.done) {
                kind = 3;
              } else {
                stepValue = step.value;
              }
            }
          }
        } catch (err) {
          kind = 1;
          stepErr = normalizeError(err, 'Failed to read sub-iterator next() result');
        }

        if (kind === 0) {
          // After a capture this was its last step: close it now.
          if (capturedErrors.length > 0) closeAbandoned();
          return valueEnvelope(bufferPromise, /* isSubIterator */ false, /** @type {R} */ (stepValue));
        }

        // Malformed result (kind 1): stop pulling from this iterator, but
        // it is still nominally open — leave it to markAsEnded to
        // .return(). A rejecting next() (kind 2) closed it per protocol,
        // so no pending close there.
        // Unordered: subRecords runs index for index with subIterators, so
        // the leaving iterator's record goes from the same index.
        if (mode === 'unordered') {
          // The newest occurrence: the front (a generator that just
          // joined), else the end when it is the only one (the oldest, under
          // FIFO turnover at large bufferSize), else a scan. rotations counts
          // the occurrences, and subRecords is aligned with subIterators.
          const last = subIterators.length - 1;
          let rotationIndex = -1;
          if (last >= 0 && subIterators[0] === subIterator) {
            rotationIndex = 0;
          } else if (subIterators[last] === subIterator && subRecord.rotations === 1) {
            rotationIndex = last;
          } else if (last >= 0) {
            rotationIndex = subIterators.indexOf(subIterator);
          }
          if (rotationIndex !== -1) {
            if (rotationIndex === 0) {
              subIterators.shift();
              subRecords.shift();
            } else if (rotationIndex === last) {
              subIterators.pop();
              subRecords.pop();
            } else {
              subIterators.splice(rotationIndex, 1);
              subRecords.splice(rotationIndex, 1);
            }
            subRecord.rotations -= 1;
          }
        } else {
          arrayDeleteInPlace(subIterators, subIterator);
        }
        if (kind === 1) recordPendingClose(subIterator);
        // Below every pending pull: the ordered mode steps only the head
        // generator, whose item precedes every pull still in flight. (The
        // source handed back as a callback result is the one exception —
        // its step slots sort after its own buffered pulls — and keeps the
        // drop of every in-flight pull it always had.)
        if (stepErr) observeError(stepErr, Number.NEGATIVE_INFINITY);
        closeAbandoned();
        return terminalEnvelope(bufferPromise, /* fromSubIterator */ true, stepErr);
      };

      // One step in flight per sub-iterator, as under for-await
      // (test/basic.spec.js, "one next() at a time"): a slot whose
      // sub-iterator has a step pending waits for it, then resolves done
      // without a call if the iterator ended or stopPulling() holds — the
      // stream closed, an abort is pending, or a fail-eventually error was
      // captured (no iterator is stepped again after a capture, as in the
      // ordered and eager modes; test/errors.spec.js).
      bufferPromise = previousStep
        // previousStep is unordered-only, where subRecord.rotations > 0 is
        // membership in subIterators without a scan. The captured record
        // cannot be replaced while this slot is in flight: the inert delete
        // needs inFlight === 0, and this slot counts until its removal.
        ? previousStep.then(() => {
          if (!stopPulling() && subRecord.rotations > 0) return safeStep(subIterator, catchSubStepErr, onSubResult);
          // Nothing chains onto a tail once pulling has stopped, so clearing
          // this settled one moves no step: the iterator has none in flight.
          // (This slot still counts in inFlight, so the record is not inert
          // yet: its removal in nextValue deletes it.)
          if (stopPulling() && subRecord.tail === bufferPromise) {
            subRecord.tail = undefined;
            closeAbandoned();
          }
          return terminalEnvelope(bufferPromise, /* fromSubIterator */ true);
        })
        : safeStep(subIterator, catchSubStepErr, onSubResult);

      if (mode === 'unordered') subRecord.tail = bufferPromise;
      else orderedSubSteps.add(subIterator);
    } else {
      // The pull's source position: fail-in-order's boundary is a position,
      // and a source may answer next() out of call order.
      const pullPosition = nextPullPosition++;
      bufferPromise = safeStep(asyncIterator, catchMainStepErr, async result => {
        // Classification: 0 = value, 1 = malformed/unreadable (source
        // still nominally open — owed a cleanup-time .return()), 2 =
        // rejected next() (closed per protocol), 3 = done.
        let kind = 0;
        /** @type {Error | undefined} */
        let stepErr;
        /** @type {T | undefined} */
        let stepValue;

        // The try contains ONLY the foreign-object reads: the done/value
        // property loads can hit Proxy get-traps or throwing
        // getters, and a throw here would otherwise reject bufferPromise —
        // breaking the "envelopes never reject" invariant. All bookkeeping
        // stays outside so a throw cannot leave it half-applied.
        // KEEP IN SYNC with the twin classification in the sub arm above.
        try {
          if (!isSpecObject(result)) {
            kind = 1;
            stepErr = new TypeError('Expected source iterator next() result to be an object');
          } else {
            // Brand check: the WeakSet alone (see errEnvelopes). A spoofed tag
            // falls through to the done/value reads, as it does for for-await.
            if (errEnvelopes.has(result)) {
              kind = 2;
              stepErr = /** @type {{ [ERR]: Error }} */ (result)[ERR];
            } else {
              const step = /** @type {IteratorResult<T, void>} */ (result);
              if (step.done) {
                kind = 3;
              } else {
                stepValue = step.value;
              }
            }
          }
        } catch (err) {
          kind = 1;
          stepErr = normalizeError(err, 'Failed to read source iterator next() result');
        }

        if (kind !== 0) {
          // Stop pulling (mainReturnedDone) in every terminal case. Only
          // the malformed/unreadable source (kind 1) is still nominally
          // open — record it for cleanup, which the mainReturnedDone
          // exclusion in markAsEnded would otherwise skip; a rejecting
          // next() (kind 2) closed it per protocol.
          mainReturnedDone = true;
          if (kind === 1) recordPendingClose(asyncIterator);
          if (stepErr) observeError(stepErr, pullPosition);
          return terminalEnvelope(bufferPromise, /* fromSubIterator */ false, stepErr);
        }

        // The source pull can settle AFTER an explicit close: the iterator
        // resolves done forever, so an envelope minted here is delivered to
        // nobody — dispatching would start fresh callback work (side
        // effects included) whose outcome silently vanishes. Drop the item
        // instead, matching the eager arm (admitOneLane's isDone guard):
        // no NEW work starts after close. Draining is unaffected — a
        // fail-eventually capture does not set isDone, so in-flight pulls
        // still dispatch and their values still surface during the drain.
        // Likewise under an undelivered abort (test/abort.spec.js), and past
        // a fail-in-order boundary: its value could never be delivered. A
        // pull BEFORE the boundary still dispatches, even after admission
        // closed — a source may answer next() out of call order, so an
        // earlier pull can settle after a later item failed, and its value
        // or earlier error comes first (test/errors-fail-in-order.spec.js).
        // Not stopPulling(): a capture drain still dispatches in-flight pulls.
        if (isDone || abortReason || pullPosition > failBoundary) {
          return terminalEnvelope(bufferPromise, /* fromSubIterator */ false);
        }

        // The dispatch sits inside the try so a synchronously-throwing
        // plain (non-async) callback becomes the same {err} envelope as a
        // rejecting one — otherwise it would reject the raw bufferPromise,
        // bypassing the errors mode entirely.
        //
        // awaitingFanOut is set right before the await below: the catch
        // retains it if that await throws. It is never cleared, as nothing
        // after the await can throw (unlike the admitOneLane twin).
        /** @type {unknown} */
        let awaitingFanOut;
        try {
          const callbackResult = callback(/** @type {T} */ (stepValue), { signal: internalSignal });
          const isSubIterator = isFanOut(callbackResult);
          if (isSubIterator) awaitingFanOut = callbackResult;
          const value = await callbackResult;

          if (isSubIterator) {
            // Never consumed from here on, so never materialized.
            if (isDone || abortReason) closeHandedOff(value);
            else unconsumedFanOuts.add(value);
          }

          return valueEnvelope(bufferPromise, /* isSubIterator */ isSubIterator, value);
        } catch (err) {
          // Awaiting a thenable fan-out threw (its `then` getter or method):
          // the result may be a running iterator nobody else will close.
          // Retained before observeError, which can run a close. After it,
          // retainAbandonedFanOut would close it at once instead: closed
          // once either way, and cleanup awaits it either way. Only the
          // order of the return() calls differs, which is unspecified.
          if (awaitingFanOut !== undefined) retainAbandonedFanOut(awaitingFanOut);
          const callbackErr = normalizeError(err, 'Unknown callback error');
          observeError(callbackErr, pullPosition);
          return terminalEnvelope(bufferPromise, /* fromSubIterator */ false, callbackErr);
        }
      });
    }

    // Recorded only now, after safeStep's synchronous foreign next(): a
    // fillOneSlot re-entered from there sees the buffer as it was before
    // this slot.
    const source = currentSubIterator || asyncIterator;
    // A source handed back by a callback (currentSubIterator ===
    // asyncIterator) counts in mainRecord: recordFor gave it that record.
    if (mode === 'ordered' && currentSubIterator) {
      // Insert after any buffer slots already produced by this sub-iterator so
      // its values stay contiguous and in order. A sub-iterator has at most
      // one pending step (the orderedSubSteps refusal above) and its settled
      // slot is consumed before the next is filled, so the loop body below
      // is entered only for the source handed back as a callback result,
      // whose main-arm slots map to the same iterator.
      // From bufferHead: the dead prefix never matches, so starting at 0
      // would insert there, where nothing reads it.
      let i = bufferHead;

      while (i < bufferedPromises.length && bufferedSources[i] === currentSubIterator) {
        i += 1;
      }

      bufferedPromises.splice(i, 0, bufferPromise);
      bufferedSources.splice(i, 0, source);
    } else {
      bufferedPromises.push(bufferPromise);
      if (mode === 'unordered') {
        /** @type {BufferSlot} */
        const slot = { index: bufferedPromises.length - 1, envelope: undefined };
        bufferedSlots.push(slot);
        // eslint-disable-next-line promise/catch-or-return -- our own never-rejecting promise
        bufferPromise.then(envelope => slotSettled(envelope, slot));
        // Unordered: the slot carries its iterator's record, not the iterator.
        bufferedSources.push(record);
        record.inFlight += 1;
      } else {
        bufferedSources.push(source);
      }
    }

    return true;
  };

  /**
   * The one abort-delivery sequence, shared by nextValue's pre-race and
   * post-race sites. Drives the "reject the next .next() once with
   * abortReason.reason, then done:true forever" contract: claim the pending
   * abort, run (or await the in-flight) cleanup, then throw the reason or
   * resolve done. Also handles the no-abort wake (a park resolved by a
   * plain close): plain cleanup-then-done.
   *
   * The claim (`delivered = true` plus the isDone read) is synchronous —
   * no await before it — so concurrent pulls can't both win, and it runs
   * BEFORE the `await markAsEnded()` so cleanup completes before the
   * reason propagates.
   *
   * An abort that is still undelivered when an explicit closer
   * (return/throw/dispose) has already set isDone is suppressed, not
   * delivered: the consumer chose to close, so a later next() resolves
   * { done: true } — matching native AsyncGenerator — instead of rejecting
   * through a closed iterator with a stale signal.reason. A parked next()
   * being woken BY the abort is unaffected (delivery there runs before
   * markAsEnded flips isDone).
   *
   * @returns {Promise<IteratorResult<R, undefined>>}
   */
  const deliverAbort = async () => {
    const claimed = (abortReason && !abortReason.delivered && !isDone)
      ? abortReason
      : undefined;

    if (abortReason) abortReason.delivered = true;

    await markAsEnded();

    if (claimed) throw claimed.reason;

    return { done: true, value: undefined };
  };

  /**
   * Routes a stream error the CONSUMER reaches through the configured error
   * mode. `fail-eventually` captures it and returns, so the caller keeps
   * draining. The committing modes commit it via the abort machinery and
   * deliver it through deliverAbort, like every committed reason: it throws
   * after cleanup (the exactly-once delivery: nothing else can deliver
   * during the markAsEnded await, since delivery is single-flight on the
   * currentStep chain). Under `fail-fast` that is only an error observed
   * here first — a malformed callback-result iterable, materialized by
   * nextValue — since the producer commits everything else on observation
   * (commitFailFast) and the post-wait abortReason check delivers it;
   * `fail-in-order` commits here, at the head, so its errors surface in
   * source order.
   *
   * The commit runs foreign abort listeners synchronously; one that calls
   * `iterator.return()` closes the iterator before the error is delivered,
   * and deliverAbort's isDone check then swallows it, as it does a
   * producer-committed error (test/errors-fail-in-order.spec.js,
   * test/errors-fail-fast.spec.js). Cleanup is awaited either way; on that
   * swallow this returns, and the caller's loop top resolves done.
   *
   * @param {Error} normalizedErr
   * @returns {Promise<void>}
   */
  const handleStreamError = async (normalizedErr) => {
    if (errorsMode !== 'fail-eventually' && !abortReason) {
      requestConsumerAbort(normalizedErr);
      await deliverAbort();
      return;
    }

    if (errorsMode === 'fail-eventually') {
      // Capture and fall through — the caller keeps draining.
      capturedErrors.push(normalizedErr);
      closeAbandoned();
    }
    // A committing mode with abortReason already set: the abort (or an
    // earlier committed error) won and owns the single rejection — this error is
    // deliberately dropped, mirroring Promise.all. Ordinary abort timing
    // can't reach here (both call sites are synchronously downstream of the
    // post-race abort re-check); the only route is synchronous user
    // re-entry, e.g. a callback result whose [Symbol.asyncIterator]() body
    // aborts the external signal and then throws. Pushing it instead would
    // be dead storage: nothing can drain-throw capturedErrors in fail-fast
    // mode, and a future drain path would turn it into a second rejection.
  };

  // Consumer: waits on a fresh per-pull park promise — raced against the head
  // slot (ordered), or resolved by the next slot to settle (unordered).
  // Abort always wins over a buffered value that may have settled in the
  // same tick — abortReason is re-checked whatever woke the pull. Typed as a plain zero-arg thunk (it never
  // reads an argument) so it can be passed straight to currentStep.then().
  /** @type {() => Promise<IteratorResult<R>>} */
  const nextValue = async () => {
    // Iterative (`continue`, never `return nextValue()`): a self-call chains
    // a pending promise per skipped slot within one pull (test/memory.spec.js).
    while (true) {
      if (abortReason) return deliverAbort();

      const nextBufferedPromise = bufferedPromises[bufferHead];

      // `true` = drain: surface any captured fail-eventually errors (throws
      // only for the first closer; later calls resolve done).
      if (!nextBufferedPromise) return markAsEnded(true);
      // Routed through markAsEnded (not a bare { done: true }) so a pull that
      // observes a concurrent closer's isDone still awaits that closer's
      // in-flight cleanup before resolving — the await-idempotence contract.
      if (isDone) return markAsEnded();

      /** @type {Awaited<BufferPromise> | undefined} */
      let resolvedPromise;

      if (mode === 'ordered') {
        // Fresh per-pull park, raced against the head alone; last in the
        // race so a head settling in the same tick is still re-checked
        // against abortReason below.
        /** @type {Promise<typeof ABORT_SENTINEL>} */
        const parkPromise = new Promise(resolve => {
          currentPark = { resolve };
        });

        // Cannot reject: every slot resolves to an envelope. Single-flight
        // (next()'s currentStep chain) is what makes the one park slot safe.
        const raced = await Promise.race([nextBufferedPromise, parkPromise]);
        currentPark = undefined;

        if (raced !== ABORT_SENTINEL) resolvedPromise = raced;
      } else {
        // Unordered, picking as a race over the buffer would: of slots
        // already settled, the earliest in the buffer; else park and take
        // the first to settle. The settled pick still takes one tick — same-
        // tick results reorder otherwise (test/values.spec.js, "should
        // process iterables in parallel"). No await between the check and
        // the park, so no settle is missed; a close or abort wakes the park
        // with nothing settled.
        resolvedPromise = takeSettledSlot(/* earliestInBuffer */ true);

        if (resolvedPromise) {
          await undefined;
        } else {
          await new Promise(resolve => {
            currentPark = { resolve };
          });
          currentPark = undefined;
          resolvedPromise = takeSettledSlot(/* earliestInBuffer */ false);
        }
      }

      // Abort wins over a slot that settled in the same tick.
      if (!resolvedPromise || abortReason) {
        return deliverAbort();
      }

      // Removed from every parallel array at once, and the bookkeeping stays
      // bounded (test/memory.spec.js). The head is the common case: cleared,
      // with an occasional compaction (removeHead). Elsewhere splice(): a
      // manual copy loop measured 20-50% slower at bufferSize 256 under
      // uneven latency.
      let slotIndex = bufferHead;
      if (bufferedPromises[bufferHead] !== resolvedPromise.bufferPromise) {
        slotIndex = (mode === 'unordered' && bufferedPromises[takenIndex] === resolvedPromise.bufferPromise) ? takenIndex : bufferedPromises.indexOf(resolvedPromise.bufferPromise, bufferHead);
      }
      if (slotIndex !== -1) {
        const slotSource = bufferedSources[slotIndex];
        if (slotIndex === bufferHead) {
          removeHead();
        } else if (slotIndex - bufferHead < bufferedPromises.length - 1 - slotIndex) {
          // Nearer the head than the tail (the common off-head case: a
          // stalled head with settled slots just behind it): shift the
          // prefix up one slot and retire the head, moving slotIndex -
          // bufferHead entries instead of the whole tail. Three splice()s
          // moving a 10000-slot tail per delivery made a stalled head 36%
          // slower than the single-array design. The moved slots' index
          // hints stay exact.
          for (let i = slotIndex; i > bufferHead; i--) {
            bufferedPromises[i] = bufferedPromises[i - 1];
            bufferedSources[i] = bufferedSources[i - 1];
            if (mode === 'unordered') {
              const slot = /** @type {BufferSlot} */ (bufferedSlots[i - 1]);
              slot.index = i;
              bufferedSlots[i] = slot;
            }
          }
          removeHead();
        } else {
          bufferedPromises.splice(slotIndex, 1);
          bufferedSources.splice(slotIndex, 1);
          // Later slots keep stale index hints: an off-head removal
          // renumbers nothing (only a parked take reads the hint, and the
          // identity check below falls back to indexOf).
          if (mode === 'unordered') bufferedSlots.splice(slotIndex, 1);
        }
        if (mode === 'unordered') {
          // Unordered slots carry a record (see bufferedSources). An inert
          // sub record leaves the WeakMap; a dormant one (only a stale tail
          // left) drops its iterator (see subRecordById).
          const slotRecord = /** @type {SubRecord} */ (slotSource);
          if (--slotRecord.inFlight === 0 && slotRecord.rotations === 0 && slotRecord.iterator) {
            if (slotRecord.tail === undefined) subRecordById.delete(slotRecord.iterator);
            else slotRecord.iterator = undefined;
          }
        }
      }

      // Wait for some of the current promises to be finished
      const {
        done,
        err,
        fromSubIterator,
        isSubIterator,
        value,
      } = resolvedPromise;

      // We are mandated by the spec to always do this return if the iterator is
      // done — via markAsEnded so the concurrent closer's cleanup is awaited too
      if (isDone) return markAsEnded();

      if (err || done) {
        if (err) {
          // Throws in fail-fast delivery; captures and returns in fail-eventually
          await handleStreamError(normalizeError(err, 'Unknown error'));
        }

        // Terminal slot: refill if a sub-iterator is in play; the loop top
        // then drains (markAsEnded) or delivers a pending abort.
        if (fromSubIterator || subIterators.length > 0) fillQueue();
        continue;
      }

      if (isSubIterator) {
        // The result stays in unconsumedFanOuts until it is materialized:
        // ownership passes to subIterators only on success, so a running
        // iterator whose member read or call throws is still closed at
        // cleanup (test/return.spec.js).

        /** @type {AsyncIterator<R, void, void> | typeof NOT_ACQUIRED | undefined} */
        let subIterator;

        try {
          subIterator = subIteratorFromResolved(value, closingOrAborting);
        } catch (subIterableErr) {
          // The callback returned a malformed async iterable — the member
          // read threw, invoking it threw, or it returned a non-object.
          // Surface it like any other stream error; cleanup closes the
          // result itself if it is an iterator.
          await handleStreamError(normalizeError(subIterableErr, 'Unknown sub-iterator error'));
          if (subIterators.length > 0) fillQueue();
          continue;
        }

        // The member read closed or aborted the stream: nothing was acquired,
        // the result itself is closed like any late hand-off, and the loop
        // top delivers the abort or awaits the close.
        if (subIterator === NOT_ACQUIRED) {
          unconsumedFanOuts.delete(value);
          closeHandedOff(value);
          continue;
        }

        // The member call above is foreign and can re-enter a close:
        // cleanup has then already snapshotted subIterators (and closed the
        // still-tracked result), so this one is closed here, and nothing is
        // delivered from a closed iterator.
        if (isDone) {
          if (subIterator) closeLate(subIterator);
          return markAsEnded();
        }

        if (!subIterator) {
          // No callable member: the value the await settled to is plain data
          // (a thenable-hybrid resolution, or a data object that merely
          // carries a non-callable Symbol.asyncIterator property).
          unconsumedFanOuts.delete(value);
          fillQueue();

          return /** @type {IteratorYieldResult<R>} */ ({ value });
        }

        unconsumedFanOuts.delete(value);
        subIterators.unshift(subIterator);
        if (mode === 'unordered') {
          const joining = recordFor(subIterator);
          joining.rotations += 1;
          subRecords.unshift(joining);
        }
        fillQueue();
        continue;
      }

      fillQueue();

      return /** @type {IteratorYieldResult<R>} */ ({ value });
    }
  };

  // ─── mode: 'eagerly-ordered' — concurrent dispatch, in-order delivery ────
  // Contract in ADVANCED.md, "Ordered mode". One lane per in-flight source
  // item, in source order; lanes[0] is the delivery head. Non-head lanes step up to
  // `laneLookahead` values ahead in the background (that overlap is the
  // concurrency win) then park; the consumer only ever waits on the head.
  // Fully isolated from the ordered/unordered hot paths — reached only through
  // the `mode === 'eagerly-ordered'` gates at construction and in next().

  /**
   * Classifies a resolved safeStep result into value / malformed / rejected /
   * done — the same ladder the two hot arms run inline, shared here by the
   * (cold, opt-in) eager lane helpers. Kept separate from the two envelope
   * factories, which stay split for their own hidden-class reasons.
   *
   * @template V
   * @param {IteratorResult<V, void> | { [ERR]: Error }} result
   * @param {string} malformedMessage
   * @param {string} readErrorMessage
   * @returns {{ kind: 0 | 1 | 2 | 3, err: Error | undefined, value: V | undefined }} kind 0 value, 1 malformed/unreadable, 2 rejected next(), 3 done
   */
  const classifyStep = (result, malformedMessage, readErrorMessage) => {
    /** @type {0 | 1 | 2 | 3} */
    let kind = 0;
    /** @type {Error | undefined} */
    let err;
    /** @type {V | undefined} */
    let value;

    try {
      if (!isSpecObject(result)) {
        kind = 1;
        err = new TypeError(malformedMessage);
      } else {
        // Brand check: the WeakSet alone, as in the fillOneSlot twins.
        if (errEnvelopes.has(result)) {
          kind = 2;
          err = /** @type {{ [ERR]: Error }} */ (result)[ERR];
        } else {
          const step = /** @type {IteratorResult<V, void>} */ (result);
          if (step.done) kind = 3;
          else value = step.value;
        }
      }
    } catch (readErr) {
      kind = 1;
      err = normalizeError(readErr, readErrorMessage);
    }

    return { err, kind, value };
  };

  /**
   * Background drainer: while a lane has an open iterator, no step in flight,
   * and fewer than `laneLookahead` buffered values, take one step. Non-head
   * lanes self-limit to `laneLookahead` and park; the head resumes as the
   * consumer drains it. Sets `lane.pending` (which never rejects) so a parked
   * nextValueEager can race it.
   *
   * @param {Lane<R>} lane
   * @returns {void}
   */
  const pumpLane = (lane) => {
    const { iterator } = lane;
    // The shared stop-set, because a lane step IS a pull: isDone (a step
    // resolving after close must not pull an iterator doCleanup already
    // .return()ed), abortReason (an abort not yet delivered — isDone flips
    // only on the delivering pull — must already stop new steps), and
    // capturedErrors (after a fail-eventually capture mode: 'ordered' never
    // steps a generator again — fillQueue refuses — so eager must stop too;
    // work already in flight still drains, but nothing new starts). The
    // guards also cover the re-pump from this function's own step handler.
    if (stopPulling() || lane.position > failBoundary || !iterator || lane.done || lane.terminalErr || lane.pending) return;
    if (lane.buffer.length >= laneLookahead) return;
    // A later holder of a shared iterator waits for the earlier ones.
    if (laneSteppers.get(iterator) !== lane) return;

    // Claimed BEFORE the foreign .next() runs: a next() re-entered from it
    // must find a step in flight and something to park on
    // (test/eager.spec.js, "re-entrancy").
    lane.pending = STEP_STARTING;
    lane.pending = safeStep(iterator, catchSubStepErr, result => {
      lane.pending = undefined;
      const { err, kind, value } = classifyStep(
        result,
        'Expected sub-iterator next() result to be an object',
        'Failed to read sub-iterator next() result'
      );

      if (kind === 0) {
        lane.buffer.push(/** @type {R} */ (value));
        pumpLane(lane); // refill toward laneLookahead; a no-op once full
        closeAbandoned(iterator);
        return lane;
      }

      // Terminal: stop stepping this lane. A malformed result (kind 1) leaves
      // the iterator nominally open — owed a cleanup-time .return(); a rejected
      // next() (kind 2) closed it per protocol; done (kind 3) needs no return.
      untrackLaneIterator(lane);
      lane.iterator = undefined;
      if (kind === 1) {
        recordPendingClose(iterator);
        lane.terminalErr = err;
      } else if (kind === 2) {
        lane.terminalErr = err;
      } else {
        lane.done = true;
      }
      if (err) observeError(err, lane.position);
      // After observeError, so a fail-fast commit or a fail-in-order
      // boundary already refuses the next holder's step it would pump.
      releaseLaneIterator(lane, iterator);
      if (err) closeAbandoned();
      else closeAbandoned(iterator);
      return lane;
    });
  };

  /**
   * Inserts a lane into a shared iterator's waiters in position order.
   *
   * @param {AsyncIterator<R, void, void>} iterator
   * @param {Lane<R>} lane
   * @returns {void}
   */
  const addLaneStepWaiter = (iterator, lane) => {
    let waiters = laneStepWaiters.get(iterator);
    if (!waiters) {
      waiters = [];
      laneStepWaiters.set(iterator, waiters);
    }
    let index = waiters.length;
    while (index > 0 && /** @type {Lane<R>} */ (waiters[index - 1]).position > lane.position) index--;
    waiters.splice(index, 0, lane);
  };

  /**
   * A lane takes a freshly acquired sub-iterator and starts stepping it — or,
   * when an earlier lane already holds the same iterator, waits behind it.
   * An earlier lane taking over from a later one chains its first step
   * behind the later lane's in-flight step, so next() calls never overlap.
   *
   * @param {Lane<R>} lane
   * @param {AsyncIterator<R, void, void>} iterator
   * @returns {void}
   */
  const acquireLaneIterator = (lane, iterator) => {
    lane.iterator = iterator;
    trackLaneIterator(lane, iterator);
    const stepper = laneSteppers.get(iterator);
    if (!stepper) {
      laneSteppers.set(iterator, lane);
      pumpLane(lane);
    } else if (stepper.position < lane.position) {
      addLaneStepWaiter(iterator, lane);
    } else {
      laneSteppers.set(iterator, lane);
      addLaneStepWaiter(iterator, stepper);
      const inFlight = stepper.pending;
      if (inFlight) {
        lane.pending = inFlight.then(() => {
          lane.pending = undefined;
          pumpLane(lane);
          closeAbandoned(iterator);
          return lane;
        });
      } else {
        pumpLane(lane);
      }
    }
  };

  /**
   * A lane lets go of its iterator (terminal step, or forfeited): the
   * earliest waiting holder, if any, takes over and is pumped.
   *
   * @param {Lane<R>} lane
   * @param {AsyncIterator<R, void, void>} iterator
   * @returns {void}
   */
  const releaseLaneIterator = (lane, iterator) => {
    const waiters = laneStepWaiters.get(iterator);
    if (laneSteppers.get(iterator) !== lane) {
      if (waiters) {
        arrayDeleteInPlace(waiters, lane);
        if (waiters.length === 0) laneStepWaiters.delete(iterator);
      }
      return;
    }
    const next = waiters?.shift();
    if (!next) {
      laneSteppers.delete(iterator);
      return;
    }
    if (/** @type {Lane<R>[]} */ (waiters).length === 0) laneStepWaiters.delete(iterator);
    laneSteppers.set(iterator, next);
    pumpLane(next);
  };

  /**
   * Producer: admits one placeholder lane and kicks off its source pull +
   * callback dispatch. The source's own FIFO ordering of `.next()` binds the
   * i-th placeholder to the i-th item, so lane order == source order even with
   * several pulls in flight. The pending promise never rejects — a sync throw,
   * a rejection, or a malformed async-iterable all become lane.terminalErr,
   * the same stream-error treatment the non-eager path gives them.
   *
   * @returns {void}
   */
  const admitOneLane = () => {
    /** @type {Lane<R>} */
    const lane = {
      iterator: undefined,
      buffer: [],
      pending: undefined,
      dispatched: false,
      done: false,
      terminalErr: undefined,
      phantom: false,
      position: nextLanePosition++,
    };
    lanes.push(lane);

    // `lane.pending` stays set to this whole promise for the lifetime of the
    // source pull AND the callback dispatch — it must NOT be cleared before the
    // `await callbackResult` below. A parked nextValueEager races the head's
    // `pending`; clearing it mid-dispatch would leave the head with no in-flight
    // event to wait on, and the consumer would busy-loop. It is settled to
    // undefined only once the lane reaches its post-dispatch state.
    lane.pending = safeStep(asyncIterator, catchMainStepErr, async result => {
      const { err, kind, value } = classifyStep(
        result,
        'Expected source iterator next() result to be an object',
        'Failed to read source iterator next() result'
      );

      if (kind !== 0) {
        mainReturnedDone = true;
        lane.dispatched = true;
        lane.done = true;
        if (kind === 3) {
          lane.phantom = true; // source exhausted — a placeholder with no item
        } else {
          if (kind === 1) recordPendingClose(asyncIterator);
          lane.terminalErr = err;
        }
        lane.pending = undefined;
        if (err) observeError(err, lane.position);
        if (err) closeAbandoned();
        return lane;
      }

      // The source pull can settle AFTER an explicit close: doCleanup has
      // already run and emptied `lanes`, so a sub-iterator built from here
      // would never be reached by cleanup and its `finally` would never run.
      // Drop the item instead of dispatching — matching the non-eager modes,
      // which only ever materialise a sub-iterator inside a `nextValue` that
      // is itself guarded by `isDone`.
      // Likewise under an undelivered abort, and past a fail-in-order
      // boundary; not stopPulling() (see the fillOneSlot twin).
      if (isDone || abortReason || lane.position > failBoundary) {
        lane.dispatched = true;
        lane.done = true;
        lane.pending = undefined;
        return lane;
      }

      // Set only across the await below: the catch retains it if that throws.
      /** @type {unknown} */
      let awaitingFanOut;
      /** @type {AsyncIterator<R, void, void> | undefined} */
      let acquiredIterator;
      try {
        const callbackResult = callback(/** @type {T} */ (value), { signal: internalSignal });
        const maybeSub = isFanOut(callbackResult);
        if (maybeSub) awaitingFanOut = callbackResult;
        const resolved = await callbackResult;
        // Cleared: the materialization below can throw into the catch, and
        // a thenable that settled is not retained (retainAbandonedFanOut).
        awaitingFanOut = undefined;

        // Closed, abort pending, or past a fail-in-order boundary while the
        // callback was in flight: nothing can be delivered, so nothing is
        // materialized (test/eager.spec.js).
        if (isDone || abortReason || lane.position > failBoundary) {
          if (maybeSub) {
            // Closed or abort pending: no lane delivers again, so close it
            // now. Past the boundary alone, earlier lanes still deliver and
            // one may own this very iterator (or settle to it later), so it
            // is left to cleanup (test/errors-fail-in-order.spec.js).
            if (isDone || abortReason) closeHandedOff(resolved);
            else unconsumedFanOuts.add(resolved);
          }
          lane.dispatched = true;
          lane.done = true;
          lane.pending = undefined;
          return lane;
        }

        // The SAME shared GetMethod re-read the non-eager arm uses — the two
        // dispatch modes must never drift on fan-out semantics.
        /** @type {AsyncIterator<R, void, void> | typeof NOT_ACQUIRED | undefined} */
        let subIterator;
        try {
          subIterator = maybeSub ? subIteratorFromResolved(resolved, closingOrAborting) : undefined;
        } catch (subIterableErr) {
          // A malformed fan-out is a callback error (the catch below), but
          // the result itself may be a running iterator: cleanup closes it,
          // as the non-eager arm's still-tracked result (test/return.spec.js).
          // Closed from inside the member call: cleanup has already run.
          retainAbandonedFanOut(resolved);
          throw subIterableErr;
        }

        // The member read closed or aborted the stream: as in the arm above.
        if (subIterator === NOT_ACQUIRED) {
          closeHandedOff(resolved);
          lane.dispatched = true;
          lane.done = true;
          lane.pending = undefined;
          return lane;
        }

        lane.dispatched = true;
        // Settle the placeholder promise before pumping so pumpLane can install
        // the lane's first step as the new `pending`.
        lane.pending = undefined;
        if (subIterator) {
          // Closed from inside the materialization above: cleanup has
          // already walked the lanes, so close this one here.
          if (isDone) {
            lane.done = true;
            closeLate(subIterator);
            return lane;
          }
          // Start stepping toward the first yield, concurrently.
          acquiredIterator = subIterator;
          acquireLaneIterator(lane, subIterator);
        } else {
          // Plain value (or a thenable-hybrid that settled to data).
          lane.buffer.push(/** @type {R} */ (resolved));
          lane.done = true;
        }
      } catch (dispatchErr) {
        // Awaiting a thenable fan-out threw: as in the fillOneSlot twin
        // (retained before observeError; only the close order depends on it).
        if (awaitingFanOut !== undefined) retainAbandonedFanOut(awaitingFanOut);
        const callbackErr = normalizeError(dispatchErr, 'Unknown callback error');
        lane.dispatched = true;
        lane.done = true;
        lane.terminalErr = callbackErr;
        lane.pending = undefined;
        observeError(callbackErr, lane.position);
      }

      if (acquiredIterator) closeAbandoned(acquiredIterator);
      else if (lane.terminalErr) closeAbandoned();
      return lane;
    });
  };

  /**
   * Producer loop: admit placeholder lanes up to bufferSize, honouring the same
   * stop conditions as fillQueue (plus mainReturnedDone, to stop pulling a
   * source that has already reported done).
   *
   * @returns {void}
   */
  const admitLanes = () => {
    while (lanes.length < bufferSize) {
      if (stopPulling() || mainReturnedDone || admissionClosed) return;
      admitOneLane();
    }
  };

  /**
   * Consumer: delivers lanes[0]'s buffered values in strict source order, only
   * ever waiting on the head lane while the rest drain in the background. Reuses
   * the same currentPark / ABORT_SENTINEL machinery and abort re-checks as
   * nextValue, so the exactly-once rejection and memory contracts are identical.
   *
   * @returns {Promise<IteratorResult<R>>}
   */
  const nextValueEager = async () => {
    // Iterative, not self-recursive: advancing past a lane re-enters from the
    // top via `continue`. A long run of already-settled heads — thousands of
    // phantom lanes from a big bufferSize over an exhausted source, or of done
    // lanes from empty-generator callbacks — is walked with no `await` in
    // between, so recursion here grew the stack by O(bufferSize) frames and
    // crashed exactly like the pre-loop fillQueue did.
    while (true) {
      if (abortReason) return deliverAbort();

      admitLanes();

      const head = lanes[0];

      // No lanes and the source is drained → close, surfacing any captured
      // fail-eventually errors for the first closer.
      if (!head) return markAsEnded(true);
      if (isDone) return markAsEnded();

      if (head.dispatched) {
        // A placeholder whose source pull resolved to done: drop and advance.
        if (head.phantom) {
          lanes.shift();
          continue;
        }

        // Head has a buffered value → deliver it (the in-order guarantee) and
        // resume stepping the head. No admission top-up here: delivering a
        // value frees no lane slot (only shifting a lane does), and every
        // path reaches this branch through the loop-top admitLanes() in the
        // same synchronous frame, so a second call could never admit.
        if (head.buffer.length > 0) {
          const value = /** @type {R} */ (head.buffer.shift());
          pumpLane(head);
          return /** @type {IteratorYieldResult<R>} */ ({ value });
        }

        // Head drained of buffered values and terminally errored → surface in
        // source order (fail-fast throws; fail-eventually captures, continues).
        if (head.terminalErr) {
          const err = head.terminalErr;
          lanes.shift();
          // No admission after this: handleStreamError leaves either a
          // captured error or a pending abort behind, and admitLanes refuses
          // both — the remaining lanes drain, mirroring fillQueue's stop.
          await handleStreamError(err);
          // `true` = drain: surface any captured fail-eventually errors.
          if (lanes.length === 0 && !abortReason) return markAsEnded(true);
          continue;
        }

        // Head fully consumed → drop and advance.
        if (head.done) {
          lanes.shift();
          continue;
        }

        // Generator head with an empty buffer → make sure a step is in flight.
        pumpLane(head);

        // During a fail-eventually drain pumpLane starts nothing new, so a
        // head with nothing buffered and nothing in flight has surfaced all
        // the work that was dispatched before the capture — forfeit its
        // remaining (never-started) values, as mode: 'ordered' does once
        // fillQueue stops. Forfeiting VALUES is not forfeiting CLEANUP:
        // ordered mode's generator stays in subIterators so doCleanup still
        // .return()s it, and this lane's live iterator must reach cleanup the
        // same way — once shifted, the lane is invisible to doCleanup's
        // `lanes` sweep, and a generator holding resources in a `finally`
        // would leak them. Without the shift the park below would wait on a
        // step that can no longer exist. Only the capture arm of stopPulling
        // can be live here — isDone and abortReason both return at the loop
        // top with no await in between — but deriving from the shared
        // predicate keeps this forfeit structurally bound to pumpLane's
        // refusal set: a new stop condition cannot leave a dispatched,
        // empty-buffer head parked on a step pumpLane refuses to start.
        // pumpLane's one other refusal, a lane past the fail-in-order
        // boundary, never applies to the head: the boundary lane carries
        // its terminalErr, so it is delivered (and the stream ends) before
        // any lane after it can become the head. closeAbandoned has usually
        // closed the head's iterator by now (the lane is then done); the
        // source handed back as a callback result, which it skips, is what
        // still reaches this branch.
        if (!head.pending && stopPulling()) {
          if (head.iterator) {
            recordPendingClose(head.iterator);
            releaseLaneIterator(head, head.iterator);
          }
          lanes.shift();
          continue;
        }
      }

      // Foreign synchronous code has run since the loop-top checks — the
      // source's .next() via admitLanes, a lane iterator's .next() via
      // pumpLane — and may have aborted or closed the iterator from inside
      // that call. The construction-time wake listener fires exactly once,
      // and resolving a park that does not exist yet is a no-op, so parking
      // now would sleep through a wake that already happened (a permanent
      // hang when the pending step never settles). Re-check both exits
      // before parking; only our own synchronous code runs from here to the
      // race, so the wake cannot be lost again.
      if (abortReason) return deliverAbort();
      if (isDone) return markAsEnded();

      const { pending } = head;
      // Always defined here (see the note above) — fail loud rather than
      // busy-loop on a resolved-instantly race if that invariant ever
      // breaks. Checked before the park is minted so the throw cannot
      // strand a live currentPark for the once-only wake listener to
      // consume.
      /* c8 ignore next */
      if (!pending) throw new Error('bufferedAsyncMap: eager head lane has no in-flight event to await');

      // Park on the head's in-flight event: the placeholder's dispatch (head
      // not yet dispatched) or a lane step (the pumpLane above guarantees
      // one), so there is always something to race the park against. A fresh
      // per-pull park keeps retention at ~0 (the memory invariant); abort
      // resolves it via the single construction-time listener.
      /** @type {Promise<typeof ABORT_SENTINEL>} */
      const parkPromise = new Promise(resolve => { currentPark = { resolve }; });
      const raced = await Promise.race([pending, parkPromise]);
      currentPark = undefined;

      if (raced === ABORT_SENTINEL || abortReason) return deliverAbort();
    }
  };

  /** @type {Promise<IteratorResult<R>>} */
  let currentStep;

  // The dispatch mode is fixed at construction — resolve the consumer
  // function once instead of re-deciding on every pull.
  const stepFn = mode === 'eagerly-ordered' ? nextValueEager : nextValue;

  /** @type {BufferedAsyncIterableIterator<R>} */
  const resultAsyncIterableIterator = {
    async next () {
      // Chain via then(nextValue, nextValue) so a rejection on one .next() does
      // not poison every subsequent call — the next call still reaches
      // nextValue() which observes the post-rejection state machine.
      if (currentStep) {
        currentStep = currentStep.then(stepFn, stepFn);
      } else {
        // currentStep is published BEFORE stepFn runs (still synchronously):
        // the eager consumer's synchronous part calls foreign .next(), and a
        // next() re-entered from there must queue behind this pull, not
        // start a second consumer (test/eager.spec.js, "re-entrancy").
        /** @type {PromiseWithResolvers<IteratorResult<R>>} */
        const firstStep = Promise.withResolvers();
        currentStep = firstStep.promise;
        firstStep.resolve(stepFn());
        // Not currentStep: a re-entered next() has already chained onto it.
        return firstStep.promise;
      }
      return currentStep;
    },
    // return() deliberately bypasses the currentStep chain: it calls
    // markAsEnded() directly (and thus internalAbortController.abort()) so a parked
    // next() awaiting a buffered promise wakes up via its per-pull park. This is
    // what lets `for await … break` work — break desugars to return() running
    // concurrently with the in-flight next().
    // `value` is awaited (matching AsyncGenerator.prototype.return) so a
    // thenable argument never lands in the IteratorResult's value field;
    // cleanup runs once but each call's result reflects its own argument.
    // If the await rejects, cleanup still runs before the rejection
    // propagates — matching the "as-if a `return value;` was inserted at the
    // suspension point" model (`finally` blocks run regardless).
    'return': async (value) => {
      // Close BEFORE awaiting the argument: native AsyncGenerator enqueues
      // the return request immediately, so a concurrent next() during a
      // still-pending return(thenable) resolves { done: true } and the
      // source is not pulled further. `false` = don't throw captured
      // fail-eventually errors on top of the consumer's explicit early
      // exit; `true` = a plain close: reject with a cleanup return() error
      // when this is the first closer and nothing else is being delivered.
      const ended = markAsEnded(false, true);
      // ended can reject while the argument is still being awaited: handled
      // here so that is never an unhandled rejection, re-awaited below.
      ended.catch(() => {});

      /** @type {R | undefined} */
      let awaited;
      try {
        awaited = await value;
      } catch (err) {
        // The argument's rejection wins over a cleanup error, as in
        // AsyncGeneratorUnwrapYieldResumption: the error is dropped.
        await ended.catch(() => {});
        throw err;
      }

      // The resolved value is threaded back here so the IteratorResult
      // mirrors *this* call's argument even after the iterator has already
      // closed.
      await ended;
      return { done: true, value: awaited };
    },
    'throw': async (err) => {
      // Spec-correct as-is: throw(err) rejects once, markAsEnded() closes the
      // iterator, and subsequent .next() returns { done: true } — no need to
      // "remember" the throw or reject forever. Pinned by test/throw.spec.js.
      // err wins over a cleanup return() error, which is dropped (no
      // surfaceCleanupError), as AsyncIteratorClose drops it under a throw.
      await markAsEnded();
      throw err;
    },

    [Symbol.asyncIterator]: () => resultAsyncIterableIterator,
    [Symbol.asyncDispose]: async () => {
      // A plain close, like return(): a first closer rejects with a cleanup
      // return() error when nothing else is being delivered.
      await markAsEnded(false, true);
    },
  };

  // Kick off construction-time prefetch: eager admits its lanes, the other two
  // modes fill the shared buffer. Same "start work immediately" contract.
  if (mode === 'eagerly-ordered') {
    admitLanes();
  } else {
    fillQueue();
  }

  return /** @type {BufferedAsyncIterableIterator<Awaited<R>>} */ (
    /** @type {unknown} */ (resultAsyncIterableIterator)
  );
}
