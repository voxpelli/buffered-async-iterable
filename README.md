<div align="center">
  <img
    src="buffered-async-iterable.svg"
    width="650"
    height="auto"
  />
</div>


Buffered parallel processing of async iterables / generators.

**Requirements**: Node.js `^22.16.0 || >=24.0.0` (native `Symbol.asyncDispose` is required). For TypeScript consumers: TypeScript ≥5.9, with a global `AbortSignal` type and `Symbol.asyncDispose` in the program (`AbortSignal` from `@types/node` or the `DOM` lib; `Symbol.asyncDispose` from `@types/node` or the `esnext.disposable` lib; the declarations reference both but import neither).

Upgrading from v1? See [UPGRADING.md](UPGRADING.md).

[![npm version](https://img.shields.io/npm/v/buffered-async-iterable.svg?style=flat)](https://www.npmjs.com/package/buffered-async-iterable)
[![npm downloads](https://img.shields.io/npm/dm/buffered-async-iterable.svg?style=flat)](https://www.npmjs.com/package/buffered-async-iterable)
[![Module type: ESM](https://img.shields.io/badge/module%20type-esm-brightgreen)](https://github.com/voxpelli/badges-cjs-esm)
[![Types in JS](https://img.shields.io/badge/types_in_js-yes-brightgreen)](https://github.com/voxpelli/types-in-js)
[![neostandard javascript style](https://img.shields.io/badge/code_style-neostandard-7fffff?style=flat&labelColor=ff80ff)](https://github.com/neostandard/neostandard)
[![Follow @voxpelli@mastodon.social](https://img.shields.io/mastodon/follow/109247025527949675?domain=https%3A%2F%2Fmastodon.social&style=social)](https://mastodon.social/@voxpelli)

## Why

A plain `for await` loop processes one item at a time — with an IO-bound body
each item waits for the previous one's network/database round-trip.
Array-based concurrency helpers (`p-map` and friends) run callbacks in
parallel but need the whole input materialised up front, which doesn't fit
streams, paginated APIs, database cursors or other unbounded sources.

`bufferedAsyncMap` sits in between: it maps an async callback over any
(async) iterable, keeping up to `bufferSize` items in flight at once while
pulling from the source only as fast as the buffer drains — bounded memory
and backpressure included. Results are yielded as they resolve (or in source
order, with `mode: 'eagerly-ordered'`), errors and cancellation follow
native-`AsyncGenerator` semantics, and cleanup is guaranteed through
`return()` / `Symbol.asyncDispose`.

Reach for something else when:

* **The input is already a reasonably-sized array** and you just want
  concurrency — an array helper like `p-map` is simpler.
* **The callback is synchronous or trivially cheap** — buffering costs more
  than it saves; a plain loop wins (see [Performance](#performance)).

## Usage

```sh
npm install buffered-async-iterable
```

### Simple

```javascript
import { bufferedAsyncMap } from 'buffered-async-iterable';

// A paginated source — yields ids one page at a time
async function * allUserIds () {
  let page = 1, batch;
  do {
    batch = await (await fetch(`https://api.example.com/users?page=${page++}`)).json();
    yield * batch.ids;
  } while (batch.hasMore);
}

// Look up each user, up to 6 (the default bufferSize) requests in flight
const users = bufferedAsyncMap(allUserIds(), async (id) => {
  const res = await fetch(`https://api.example.com/users/${id}`);
  return res.json();
});

for await (const user of users) {
  console.log(user.name); // Yielded as they resolve, not in source order
}
```

### Deterministic cleanup with `await using`

The returned iterator implements `Symbol.asyncDispose`, so on runtimes with [explicit resource management](https://github.com/tc39/proposal-explicit-resource-management) (Node 24+, or TypeScript ≥5.2 targeting older runtimes) it can be bound with `await using` — the source's `.return()` is then guaranteed to run when the scope exits, even if the loop is never reached:

```javascript
import { bufferedAsyncMap } from 'buffered-async-iterable';

await using mappedIterator = bufferedAsyncMap(source, async (item) => {
  return lookup(item);
});

const config = await loadConfig(); // throws? cleanup still runs

for await (const item of mappedIterator) {
  handle(item, config);
}
```

A plain `for await … of` already closes the iterator on `break`/`throw` by itself, so `await using` is optional — see [Resource management](#resource-management) for the details.

### Collecting into an array

```javascript
import { bufferedAsyncMap } from 'buffered-async-iterable';

const results = await Array.fromAsync(bufferedAsyncMap(input, async (item) => {
  return lookup(item);
}));
```

### Fanning out — async generator callbacks

A callback can be an async generator; everything it yields is merged into the
main stream, load-balanced against the source and any other in-flight
generators:

```javascript
import { bufferedAsyncMap } from 'buffered-async-iterable';

const allFiles = bufferedAsyncMap(topLevelDirs, async function * (dir) {
  for (const entry of await readdir(dir)) {
    yield `${dir}/${entry}`;
  }
});

for await (const file of allFiles) {
  console.log(file);
}
```

The input can just as well be a plain array or any sync iterable — `bufferedAsyncMap(['a', 'b'], …)` works the same way.

### Merging iterables

```javascript
import { mergeIterables } from 'buffered-async-iterable';

const merged = mergeIterables([
  // A tailed file waits for its next line. Handed over as a function, each
  // input gets the merge's own signal, which aborts when the merge closes,
  // so a break ends that wait at once (see Cancellation).
  (signal) => tailLogFile('a.log', { signal }),
  (signal) => tailLogFile('b.log', { signal }),
  ['startup-marker'],
]);

for await (const line of merged) {
  console.log(line); // Lines from all sources, interleaved as they arrive
}
```

In the default unordered mode at most `bufferSize` inputs are open at a time, and a later input starts only once an earlier one ends. Once `bufferSize` never-ending inputs (tailed files, say) are open, the rest never start: set `bufferSize` to at least the number of inputs.

## API

### bufferedAsyncMap()

Applies `callback` to every item of `input`, keeping up to `bufferSize` calls in flight at once — `bufferSize` is the concurrency limit — and yielding values as they resolve.

#### Syntax

`bufferedAsyncMap(input, callback[, { bufferSize=6, cleanupTimeout, mode='unordered', lookahead, signal, errors='fail-eventually' }]) => BufferedAsyncIterableIterator`

The returned `BufferedAsyncIterableIterator` type (exported in the type declarations) is an `AsyncIterableIterator` that additionally guarantees `return()`, `throw()` and `[Symbol.asyncDispose]()` to be present. The options type is exported as `BufferedAsyncMapOptions`: a union keyed on `mode`, so the combinations that throw at construction (`errors: 'fail-in-order'` without an ordered mode, `lookahead` outside `'eagerly-ordered'`) are compile errors too. A wrapper that forwards options should take `BufferedAsyncMapOptions` rather than an interface of its own with independent `mode` / `errors` / `lookahead` keys, which is not assignable to it.

Two things worth knowing up front (the full contract lives in [Advanced semantics](ADVANCED.md)):

* **Construction starts work immediately.** Up to `bufferSize` items are pulled and their callbacks dispatched before the first `.next()` — that is the prefetching the library exists for. An async-generator callback's body does not run until the generator is first stepped: in the unordered and ordered modes that is once the consumer reaches its result, while `'eagerly-ordered'` starts it at dispatch. Construct close to consumption, or pair early construction with `await using` so an error before the loop doesn't strand in-flight work.
* **No two-way communication.** Values passed to `next(v)` are ignored, and `throw(err)` terminates the iterator rather than being forwarded to the source.

#### Arguments

* `input` – either an async iterable, an ordinary iterable or an array (string primitives — although iterable — are rejected eagerly; spread first if iterating characters is intended. A boxed `new String('abc')` input is not rejected: it iterates its characters, as `for await` does. `mergeIterables` rejects boxed string elements too). It may also be a function `(signal) => iterable`, the cancel channel for a live source: it is called once, at construction, with the signal every callback receives, which aborts on every close. A function that carries `Symbol.asyncIterator` or `Symbol.iterator` is iterated instead, as before. The function must return the iterable synchronously: a throw, or a result that is not an iterable (an `async` function's promise, a string), throws from `bufferedAsyncMap` itself, after the signal it was handed has been aborted. See [Cancellation](#cancellation).
* `callback(item, { signal })` – an async function or an async generator. Values from async-generator callbacks are merged into the main stream (in the default unordered mode the buffer is refilled from whichever iterator — the input included — has the fewest items in flight, and at most `bufferSize` callback-returned iterables are open at a time: a later one starts only once an earlier one ends; with `mode: 'ordered'` the current sub-iterator is drained first). Only an async iterable the callback returns directly fans out: an `async` function that resolves to one delivers it as a value. The second argument's `signal` aborts on cancellation — see [Cancellation](#cancellation).

#### Options

* `bufferSize` – _optional_ – defaults to `6`, the max number of items processed simultaneously ([how to choose it](#choosing-buffersize)). Prefetching is speculative — up to `bufferSize` concurrent `next()` calls can be in flight before one resolves `done` (after which the source is never pulled again); async-generator sources serialize those natively, but a hand-rolled iterator that throws on concurrent pulls should use `bufferSize: 1` (which still lets a `break` call its `return()` while a prefetched `next()` is pending, in the unordered and ordered modes) or be wrapped in an async generator, which serializes both. Details in [Advanced semantics](ADVANCED.md#construction-and-the-prefetch-model).
* `cleanupTimeout` – _optional_ – a millisecond cap on how long close/abort waits for the source's `.return()` to settle. A live or never-ending source that can wait indefinitely for data holds the close until that wait ends: hand it over as a function input instead, so the close can end the wait (see [Cancellation](#cancellation)), and keep this cap for a source that cannot take a signal or hangs inside its own `.return()`. Must be a finite positive number no larger than `2147483647` (Node's timer maximum; `Infinity` is rejected — *omit* the option for unbounded waiting). Defaults to no timeout (await forever), matching `AsyncGenerator`. See [Cancellation](#cancellation).
* `mode` – _optional_ – defaults to `'unordered'`. How callbacks are dispatched and results delivered:

  | `mode` | Behaviour |
  | --- | --- |
  | `'unordered'` (default) | Callbacks run concurrently, up to `bufferSize`; results are delivered as they settle. |
  | `'ordered'` | Async-generator callbacks run one at a time, serially, whatever the `bufferSize`; use `'eagerly-ordered'` to run them concurrently. Plain-value callbacks still run concurrently. Results are delivered in source order. |
  | `'eagerly-ordered'` | Callbacks, async generators included, run concurrently, up to `bufferSize`; results are delivered in source order. |

  For plain-value callbacks the two ordered modes differ only in how they buffer; prefer `'eagerly-ordered'`, and pick `'ordered'` only when generator callbacks must not overlap. See [Ordered mode](ADVANCED.md#ordered-mode).
* `ordered` – _optional, deprecated_ – the v1 boolean spelling of `mode`, with unchanged behaviour: `false` is `mode: 'unordered'`, `true` is `mode: 'ordered'`. Passing both `mode` and `ordered` throws, even when they agree.
* `lookahead` – _optional_ – **`mode: 'eagerly-ordered'` only** (a positive integer, default `1`; throws with any other mode). How many values a not-yet-at-head input may buffer ahead of delivery — total buffering is bounded at `bufferSize × lookahead`. It trades memory (and, under shared-resource contention, the head's critical-path priority) for pipeline depth on deep per-item generators; `bufferSize` is the lever for contention. See [Ordered mode](ADVANCED.md#ordered-mode).
* `signal` – _optional_ – an `AbortSignal`. When aborted, the next `iterator.next()` rejects with `signal.reason` exactly once and all later calls resolve `{ done: true, value: undefined }`. See [Cancellation](#cancellation).
* `errors` – _optional_ – defaults to `'fail-eventually'`; also `'fail-fast'`, and `'fail-in-order'` (ordered modes only: it throws with `'unordered'`, the default mode). Controls how errors from the callback or the source surface to the consumer. See [Errors](#errors).

Only `undefined` counts as an omitted option; `null` or any other value outside the documented ones throws a `TypeError` that names the option and the fix.

The returned iterator also implements `Symbol.asyncDispose`, so it can be used with `await using` for deterministic cleanup. See [Resource management](#resource-management).

### mergeIterables()

Merges all given (async) iterables in parallel, returning the values as they resolve. Thin wrapper over [`bufferedAsyncMap`](#bufferedasyncmap) — `mergeIterables(list)` is equivalent to `bufferedAsyncMap(list, async function * (x) { yield * x })` plus eager per-element validation; see that section for the full semantics of each option. Returns the same iterator shape (including `Symbol.asyncDispose`); validation is eager and covers the elements: a non-iterable element throws at call time with its index (`Expected input[1] to have a callable Symbol.asyncIterator or Symbol.iterator`), and string elements are rejected outright — merging `'abc'` as the characters `'a'`, `'b'`, `'c'` is almost always a mistake; spread the string first if that is genuinely intended.

#### Syntax

`mergeIterables(input[, { bufferSize=6, cleanupTimeout, mode='unordered', lookahead, signal, errors='fail-eventually' }]) => BufferedAsyncIterableIterator`

#### Arguments

* `input` – an array of async iterables, ordinary iterables and/or arrays. An element may also be a function `(signal) => iterable`, as for `bufferedAsyncMap`'s `input`: every such element is called once, in array order, at construction, with the same signal, and its result is validated as an element is (`Expected input[1]() to …`). An element past the open-input cap is called then too, but not started until a slot frees; if the merge closes first, the signal is all that reaches it.

#### Options

* `mode` – _optional_ – defaults to `'unordered'`: values are interleaved as they resolve, from at most `bufferSize` open inputs at a time. A later input starts only once an earlier one ends, so once `bufferSize` never-ending inputs are open the rest never start; set `bufferSize` to at least the number of inputs to merge them all. `'ordered'` preserves the input array order by draining the first iterable completely before pulling from the second (an endless first input starves the rest); `'eagerly-ordered'` pulls up to `bufferSize` inputs concurrently while still preserving input order (an endless input holds back every later one there too).
* The remaining options (`bufferSize`, `cleanupTimeout`, the deprecated `ordered`, `lookahead`, `signal`, `errors`) behave exactly as documented under [`bufferedAsyncMap`](#bufferedasyncmap), and are validated the same way.

## Cancellation

Pass an `AbortSignal` and abort it whenever you want to stop iteration:

```javascript
import { bufferedAsyncMap } from 'buffered-async-iterable';

const ac = new AbortController();
setTimeout(() => ac.abort(new Error('took too long')), 5000);

try {
  for await (const item of bufferedAsyncMap(source, async (item) => {
    return await fetchItem(item);
  }, { signal: ac.signal })) {
    console.log(item);
  }
} catch (err) {
  // err === ac.signal.reason
}
```

Aborting cancels *consumption* of the source: the next `iterator.next()` (or the one already waiting) rejects with `signal.reason` exactly once (after the source's cleanup has run), unless the iterator is closed before a `next()` takes the abort, and every later call resolves `{ done: true }`. In-flight callbacks continue running until they settle — to cancel network/IO inside your callback, forward the per-callback `signal` (the second argument, always present even without `options.signal`; it aborts on any iterator close) into `fetch`/`undici`/etc:

```javascript
bufferedAsyncMap(source, async (item, { signal }) => {
  const res = await fetch(`https://api.example.com/items/${item}`, { signal });
  return res.json();
}, { signal: ac.signal });
```

Every close (a `break`, `return()`, an abort, a `fail-fast` or `fail-in-order` error) waits for the source's `.return()`, and for that of every iterator a callback returned. An async generator runs a `return()` only after its pending `next()` has settled, and the library nearly always has a prefetched `next()` pending. So a live or never-ending source that is waiting for data (a tailed file, a queue, a socket) holds the close until its next item arrives, which may be never.

Give such a source a cancel channel: pass `input` as a function. It is called once, at construction, with the library's own signal, the one every callback receives, and that signal aborts at the start of every close, so the source can end the wait it is blocked in and the close completes, with the source's `finally` run:

```javascript
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

// tail -f as an async iterable of lines. Aborting the signal kills the
// process, its output ends, and a next() waiting for a line resolves done.
function tailLogFile (path, { signal }) {
  const tail = spawn('tail', ['-n', '0', '-f', path], { signal });
  tail.on('error', () => {}); // the AbortError the kill reports
  return createInterface({ input: tail.stdout });
}

for await (const entry of bufferedAsyncMap((signal) => tailLogFile('app.log', { signal }), parseLine)) {
  if (entry.isLast) break; // aborts the signal: tail exits and the loop ends at once
}
```

Prefer this to `cleanupTimeout` for a live source: a timeout only stops waiting, so the close completes but the source's `finally` still runs only when its pending step settles, and every close costs the full timeout. `mergeIterables` takes function elements the same way. For an iterator a callback returns, the per-callback `signal` is that channel already, so a merge of live sources can also be written as a fan-out, `bufferedAsyncMap(['a.log', 'b.log'], (path, { signal }) => tailLogFile(path, { signal }))`.

The signal aborts on a close, not on a captured error: under the default `'fail-eventually'` the signals abort only once the work in flight has drained, and a source step waiting for data holds that drain, with or without a cancel channel or `cleanupTimeout`. Use `'fail-fast'`, or `'fail-in-order'` in the ordered modes, for a live source: their errors abort the signal when committed. A started callback-returned iterator a captured error leaves unstepped is `return()`ed once the error is captured, so its `finally` runs then.

`cleanupTimeout` remains for a source that cannot take a signal (a generator object handed over as it is) or that hangs inside its own `.return()` cleanup. It bounds how long abort/close waits for it:

```javascript
for await (const item of bufferedAsyncMap(maybeWedgedSource, fn, {
  signal: ac.signal,
  cleanupTimeout: 1_000,
})) { /* … */ }
```

The finer points — pre-aborted signals, abort-vs-error precedence, the exactly-once contract's interaction with explicit `return()`, per-callback signal timing — are specified in [Advanced semantics](ADVANCED.md#cancellation-in-depth).

## Errors

There are three error modes:

### `'fail-eventually'` (default)

After the first **captured** error, no further items are pulled from the source. Capture happens when the failed item's result is consumed — in both ordered modes an error behind earlier items is not captured until it reaches the delivery head, so source pulls and callback dispatches can continue until then (see [Advanced semantics](ADVANCED.md#errors-in-depth)). Items already in flight continue to drain — a source pull already in flight still dispatches its callback, and their successful values still surface — but no generator callback is stepped again, in any mode, so this is not a successful-prefix guarantee: in the unordered mode a later failure can cut an earlier generator short. A started generator that is not stepped again is closed as soon as no step is in flight on it, so its `finally` runs at the error rather than at the end of the drain. A source blocked in `next()` holds the drain, with or without a cancel channel or `cleanupTimeout`: use `'fail-fast'` with a [cancel channel](#cancellation) for a live source. When the buffer empties, the captured errors are thrown: a single error is thrown directly (identity preserved), two or more are wrapped in an [`AggregateError`](https://developer.mozilla.org/docs/Web/JavaScript/Reference/Global_Objects/AggregateError) (in capture order). Wrap your callback in `try/catch` if you need per-item isolation.

### `'fail-fast'`

Mirrors `Promise.all`: the first error **observed**, from the callback, a generator callback's step or the source, in any position and any mode, ends the stream. At that moment every per-callback signal aborts with the error, nothing new is pulled or dispatched, and values that had settled but not been pulled are discarded. The next `iterator.next()` (or the one already waiting) rejects with the original error, once; later calls return `{ done: true }`. A slow or stalled earlier item does not hold the error back. Only work that has run can fail: under `mode: 'ordered'` a later generator callback is not started until it reaches the head, and in the unordered and ordered modes a callback-returned iterable is only opened when it is pulled, so an error from opening it is observed then.

```javascript
for await (const item of bufferedAsyncMap(source, fn, { errors: 'fail-fast' })) {
  // the first error observed anywhere halts iteration
}
```

The error is committed promptly; the rejection still waits for cleanup, so a generator callback that ignores its signal delays it unless `cleanupTimeout` is set. Closing the iterator (`return()`, dispose, `break`) after the error is committed but before a `next()` takes it closes without surfacing the error — that includes a per-callback abort listener that calls `iterator.return()`. A `next()` that has already taken the error still rejects with it, even if the iterator is closed while cleanup runs. Use `'fail-in-order'` when every successful result before the failure must be seen; `'fail-eventually'` stops pulling only once the error is captured (in the ordered modes, when it reaches the delivery head), then drains the work already in flight and throws.

### `'fail-in-order'`

For `mode: 'ordered'` and `'eagerly-ordered'` only (it throws with the unordered mode, so `{ errors: 'fail-in-order' }` on its own throws: add a `mode`). Delivers the successful prefix in source order, then rejects with the error of the earliest failing source position, once; nothing after that position is delivered, drained or aggregated. No new source item is pulled after the first observed failure (a pull already in flight still dispatches if its item precedes the failure), and items past the failure are no longer stepped; the per-callback signals abort only when the consumer reaches the failure. The `next()` that reaches it rejects with the error even if the iterator is closed during cleanup; only a per-callback abort listener that calls `iterator.return()` inside that abort closes the iterator without surfacing the error, as under `'fail-fast'`.

External abort takes precedence over errors that are not yet committed (captured, or behind the delivery head under `'fail-in-order'`); the exact precedence rules (and how malformed source results are surfaced) are specified in [Advanced semantics](ADVANCED.md#errors-in-depth).

## Resource management

A plain `for await … of` already closes the iterator (calls its `.return()`, which runs the source's cleanup) when the loop `break`s, `return`s or throws — no extra syntax needed for the common case. On *normal* completion the language calls no `.return()` at all (that is plain `for await` semantics, not a quirk of this library); it isn't needed there, because a source that ran to exhaustion has already run its own cleanup, and this iterator runs its end-of-stream cleanup on that same path.

The returned iterator additionally implements `Symbol.asyncDispose`, so it can be bound with [`await using`](https://github.com/tc39/proposal-explicit-resource-management). That covers the gap a loop can't: the iterator being created but the loop never entered (or the iterator being handed around before it's consumed):

```javascript
await using iterator = bufferedAsyncMap(source, fn);

const config = await loadConfig(); // throws? cleanup still runs

for await (const item of iterator) {
  handle(item, config);
}
```

`Symbol.asyncDispose` is equivalent to calling `iterator.return()` for cleanup and is idempotent — the double cleanup from `await using` plus a completed loop is harmless. The native `await using` *syntax* requires Node 24+ (TypeScript ≥5.2 transpiles it for older targets); where it isn't available everything works as it always has.

Closing can throw, as with a native `for await`: when the `return()` of the source or of an iterator a callback returned rejects (or resolves to something other than an object), the first close — a `break`, `iterator.return()`, `[Symbol.asyncDispose]()` and so `await using` — rejects with that error, after every iterator has still been closed. When a loop body throws, its error wins and the close error is dropped; when an `await using` scope throws and the close fails too, the scope ends with a `SuppressedError` carrying both. While an abort or an `errors` error is being delivered, the close stays quiet. Await or `.catch()` a manual `iterator.return()` or `[Symbol.asyncDispose]()`: left floating over a failing source, it is an unhandled rejection. The exact rules are in [Advanced semantics](ADVANCED.md#iterator-protocol-details).

Both `bufferedAsyncMap` and `mergeIterables` return this same iterator shape.

## Performance

`npm run bench` runs a [mitata](https://github.com/evanwashere/mitata) suite covering the main design decisions. The findings:

* **There is a per-item buffering tax.** Routing values through `bufferedAsyncMap` costs more than a bare `for await` loop — roughly **20–25×** on synchronous-ish work. The library pays for itself when the callback is genuinely async / IO-bound and benefits from prefetching up to `bufferSize` items in parallel — for trivial synchronous transforms, a plain loop wins.
* **`bufferSize` is a concurrency/memory trade-off.** Larger buffers keep more work in flight and prefetch further ahead of the consumer. With trivial callbacks, the cost per pull stays close to flat up to about 10 000 slots in every mode (about 1–3 µs per pull). In the unordered mode a pull scans from the head to the earliest settled slot, so sparse settlement in a large buffer costs more. `'eagerly-ordered'` jumps somewhere between 10 000 and 14 000 slots, to about 30 µs per pull (see [Advanced semantics](ADVANCED.md#construction-and-the-prefetch-model)). The default of `6` is a reasonable midpoint.
* **Async-generator callbacks are serial under `mode: 'ordered'`.** That mode feeds from the current sub-iterator only, so a generator callback runs one at a time regardless of `bufferSize`. Use `mode: 'eagerly-ordered'` (concurrent dispatch, in-order delivery) if you need concurrent execution with source-order delivery. See [Ordered mode](ADVANCED.md#ordered-mode).
* **The optional machinery is effectively free.** Passing `options.signal`, choosing an `errors` mode, feeding a sync iterable or array instead of an async generator, and using `mergeIterables` instead of a direct call all measure within a few percent of the base case.
* **Long streams don't accumulate memory.** Retention on unbounded streams is ~0 bytes per item, guarded by `test/memory.spec.js` — see [Advanced semantics](ADVANCED.md#memory-guarantees).

These ratios are *indicative of the shape of the cost* — measured on the maintainer's machine, not a benchmark report. `npm run bench` reproduces them locally; `npm run bench:json` captures a JSON snapshot for before/after diffing.

### Choosing `bufferSize`

`bufferSize` is how many callbacks run at once, so by Little's law the throughput you get is roughly `bufferSize ÷ callback latency`. Raising it helps only until something downstream becomes the bottleneck: your loop body, or the service you call. One exception: async-generator callbacks under `mode: 'ordered'` run one at a time whatever the `bufferSize`, so a bigger buffer does not speed them up (use `mode: 'eagerly-ordered'` for that).

* **A starting point:** `callback latency ÷ time your loop spends per item`. For example, 200 ms requests consumed at 5 ms each suggest about 40.
* **If the loop does almost nothing:** `requests per second the service tolerates × callback latency`. 20 req/s at 300 ms is about 6, the default. This is only an estimate of the average rate: `bufferSize` caps how many requests are in flight, not how many start per second. Even at exactly 300 ms, four rounds of six can start inside one second (24 requests), and faster responses push it higher. If the service enforces a quota, add a rate limiter in the callback.
* **Headroom:** add some for latency spikes, but keep it small. Past the bottleneck a bigger buffer buys no throughput.
* **What over-buffering costs:** it holds more results in memory, and it starts more work that is thrown away if you `break` or abort, because up to `bufferSize` callbacks are started up front and aborts don't cancel them (an async-generator callback's body starts at dispatch only under `'eagerly-ordered'`; the other modes start it when the consumer reaches it). In the ordered modes, one slow item also holds up every finished result behind it.
* **`bufferSize: 1`** gives strictly sequential processing, and keeps one `next()` in flight on a hand-rolled source. That one is a prefetch in the unordered and ordered modes, so a `break` still calls the source's `return()` while it is pending; a source that cannot take that should be wrapped in an async generator instead.

## Advanced semantics

The precise contracts — prefetch model, iterator-protocol details, abort
delivery, error precedence, memory guarantees — are documented in
[ADVANCED.md](ADVANCED.md). Everything there is pinned by the test
suite, except the passages it marks as not pinned or not specified.

## Similar modules

* [`hwp`](https://github.com/mcollina/hwp) – iterates over an async iterable with concurrency, like this module; no nested-generator fan-out, merge helper or buffer load-balancing
* [`p-map`](https://github.com/sindresorhus/p-map) – concurrent async mapping; its `pMapIterable` accepts async-iterable input with `concurrency` + `backpressure` options, but delivers strictly in order (no yield-as-they-resolve) and has no generator fan-out, merge helper, `Symbol.asyncDispose` or abort-delivery contract
* Node's [`ReadableStream.prototype.pipeThrough`](https://nodejs.org/api/webstreams.html) / [`stream.pipeline`](https://nodejs.org/api/stream.html) – heavier-weight streaming with transforms, when you're already in stream land

<!-- ## See also

* [Announcement blog post](#)
* [Announcement tweet](#) -->
