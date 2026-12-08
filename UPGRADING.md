# Upgrading from v1 to v2

v2 keeps the two entry points, `bufferedAsyncMap()` and `mergeIterables()`.
Even a v1 `bufferedAsyncMap` call with a well-formed async-function callback
that takes only the item, and no options, can notice some of the changes
below, for example:

* two or more errors arrive as an `AggregateError`;
* a close can reject with a source's `return()` error;
* a `next()` after a rejected one resolves done instead of rejecting again;
* results that settle in the same tick can be delivered in a different order;
* `return(value)` resolves with the value passed to it.

A `mergeIterables` call is also affected by the rows and sections that name
it. The changes below are the ones that can affect existing code without a
compile error.

## Requirements

* Node.js `^22.22.2 || ^24.15.0 || >=26.0.0` (v1: `>=18.6.0`).
  `Symbol.asyncDispose` is used natively. Node 23 and 25 are not supported,
  and on the 22 and 24 lines the floor is a recent patch release (the floor
  of the package's own build tooling, npm-run-all2 9, which 2.0.0 adopts), so update within the
  line first if npm reports an engine mismatch.
* TypeScript `>=5.9` for the bundled types. They reference the global
  `AbortSignal` type and `Symbol.asyncDispose` without importing them, so
  the program needs `@types/node`, or else the `DOM` lib for `AbortSignal`
  and the `esnext.disposable` lib for `Symbol.asyncDispose`; a strict
  project with neither gets "Cannot find name 'AbortSignal'" or a missing
  `asyncDispose` on `SymbolConstructor`.

## Changes that can alter the behaviour of existing v1 code

### The callback receives a second argument

Every callback is now called as `callback(item, { signal })`. A callback
that ignores extra arguments is unaffected, but a JavaScript callback with
an optional or defaulted second parameter now receives that object there.
With `const scale = async (x, factor = 10) => x * factor`,
`bufferedAsyncMap([1, 2], scale)` yielded `10` and `20` in v1 and yields
`NaN` twice in v2. TypeScript rejects such a callback at compile time;
plain JavaScript does not. Pass a wrapper that forwards only the item:
`bufferedAsyncMap([1, 2], (x) => scale(x))`.

### `mergeIterables(input, { ordered: true })` now drains in input order

v1 accepted `ordered` on `mergeIterables` and ignored it: the inputs were
always interleaved. v2 honours it, so the first input is drained completely
before the second is pulled. **An infinite or long-lived first input now
starves every later one.** Remove the option to keep v1's interleaving, or
use the eagerly ordered mode (below) to pull the inputs concurrently while
still delivering in input order.

### Two or more errors arrive as an `AggregateError`

In the default error mode the stream drains and then throws. v1 threw the
first error and dropped the rest. v2 throws a single error directly (same
identity as before) and wraps two or more in an `AggregateError` whose
`errors` are in capture order. Code that inspects the thrown error's
`message` or class must unwrap `err.errors` when `err instanceof
AggregateError`.

### No generator callback is stepped once an error is captured

In the default mode, v1 kept delivering values from a generator callback
after another item failed, as long as it had already called `next()` on that
generator. How many it delivered depended on `bufferSize`. If item 0's
callback returns a generator yielding `g0` to `g4` and item 1 throws, v1
delivered `g0`, `g1`, `g2` at `bufferSize: 6`, but only `g0` at
`bufferSize: 2`. v2 steps no generator, or any other iterator a callback
returned, once the first error is captured. That is the same rule as the
ordered modes, and the same output at every `bufferSize`: here `g0` only.
Values a generator yielded before the capture are still delivered, and
items already in flight still run. A started generator that is not stepped
again is closed (`return()`ed, so its `finally` runs) as soon as no step is
in flight on it, not at the end of the drain: one holding a lock across a `yield`
could otherwise keep the drain waiting for ever. If you need every value a
generator produces before the error, use `errors: 'fail-in-order'` with an
ordered mode.

### Invalid options throw instead of being coerced

| Call | v1 | v2 |
| --- | --- | --- |
| `bufferSize: 2.5`, `0`, `-1` | accepted | `TypeError` (positive integer) |
| `ordered: 1`, `'yes'` | treated as truthy | `TypeError` |
| `ordered: null` | treated as falsy (unordered) | `TypeError` |
| `mode` and `ordered` both set, even agreeing | n/a | `TypeError` |
| `errors: 'fail-in-order'` without an ordered mode | n/a | `TypeError` |
| a string element in `mergeIterables` | merged char by char | `TypeError` |
| a `mergeIterables` input that is iterable but not an array (a `Set`, a generator) | merged | `TypeError` |
| a non-iterable `mergeIterables` element | failed later, mid-stream | `TypeError` at the call |
| an unknown `errors` value, a non-`AbortSignal` `signal` | n/a | `TypeError` |

Only `undefined` counts as an omitted option: `null` for `bufferSize`, `mode`, `errors`,
`lookahead`, `cleanupTimeout` or `signal` throws too. `mergeIterables`
validates its options, its array and every element when it is called, not
at the first `next()`.

### Non-`Error` rejections keep their value

A callback or source that rejects with a non-`Error` (`throw 'oops'`) still
surfaces as a wrapping `Error`, as in v1; the original value is now on its
`.cause`.

### Conformance with `for await`

These bring edge cases in line with what native `for await` does. Most of
them only matter for hand-written iterators and exotic objects; the
microtask item can affect any unordered call.

* A callback that returns a function carrying a `Symbol.asyncIterator`
  method now has that function iterated, as `for await` would. v1 accepted
  only objects there, so it delivered the function itself as a value.
* Iterator results that are Proxies with a `has` trap iterate normally (the
  trap is no longer consulted).
* An own `then` property on the promise returned by `next()` or `return()`
  is no longer invoked when that promise is a native `Promise`; a
  non-promise thenable is still resolved through its `then`.
* A throwing `constructor` getter on the promise returned by `next()` is a
  stream error, delivered through the configured error mode, rather than a
  synchronous throw from the constructor call.
* One fewer microtask per pull. Unordered results that settle in the same
  tick may be delivered in a different relative order than before. Code
  must not depend on microtask-exact interleaving.
* A cleanup hook that awaits its own iterator's close (a source `return()`
  or an abort listener that awaits `iterator.return()`) no longer resolves
  early; like a native async generator awaiting its own `return()`, it
  never settles. Set `cleanupTimeout` if such a hook cannot be avoided.
* A method whose own `call` property is shadowed is still invoked
  (`return`, `Symbol.asyncIterator`, `Symbol.iterator`).
* The source is never pulled again once a `done` result has resolved (v1
  could issue further `next()` calls after it).

### Closing and aborting

* After a `next()` rejects, later `next()` calls resolve done, as for a
  native async generator. v1 `bufferedAsyncMap` rejected each of them with
  the same error, including calls already queued
  (`Promise.allSettled([it.next(), it.next()])` saw two rejections). A `for await`
  loop never sees the difference: it stops at the first rejection.
* `return()`, `throw()` and `[Symbol.asyncDispose]()` settle only after
  every source and sub-iterator has been released, including one acquired
  while the close was in progress. Concurrent closers all wait for the same
  cleanup.
* Once the iterator is closed, or an abort is waiting to be delivered, no
  new callback is started for a source item that arrives afterwards, and
  (eagerly ordered mode) no sub-iterator is acquired from a callback that
  settles afterwards.
* `return(value)` resolves `{ done: true, value }` and awaits a thenable
  `value`, as `AsyncGenerator` does. v1 resolved `{ done: true }` and
  dropped the argument.
* A close still waits for a source blocked in `next()`, as v1's did: an
  async generator runs `return()` only after its pending step. **Migration
  tip for live sources:** where v1 code closed a never-ending source with a
  side channel (an `AbortController` aborted before `break`) or now reaches
  for `cleanupTimeout`, hand the source over as a function instead,
  `bufferedAsyncMap((signal) => tail(path, { signal }), fn)`, and drop the
  side channel: the library aborts that signal on every close, external
  aborts and `'fail-fast'` errors included. Under the default
  `'fail-eventually'` a captured error is not a close, so the drain still
  waits for the blocked step; use `'fail-fast'` for live sources.

### A close rejects with a `return()` error

v1 swallowed the rejections of the `return()` it called on the source and
on callback-returned iterators while closing. v2 surfaces it the way a
native `for await` does: the first close (a `break`, `iterator.return()`,
`[Symbol.asyncDispose]()` or `await using`) rejects with the first such
error, callback-returned iterators newest first and the source last, after
every iterator has still been closed. A second close and every `next()`
resolve done. The close stays quiet when a loop body or `throw(err)` already
carries an error, when `return(promise)` gets a rejecting argument, while an
abort or an `errors` error is being delivered, when `cleanupTimeout` cuts
the close short, and for the iterators it closes outside its own batch (one
a callback settles to after the close, one never consumed in the unordered
or ordered mode, one closed early after an error). A stream that runs to its end calls no `return()`, so
nothing changes there.

* **A `return()` that resolves to a non-object is a `TypeError`.** A
  hand-written iterator with `return() {}` (which answers `undefined`), or
  `async return () {}`, now makes the close reject with a `TypeError`, as in
  a native close. Answer an `IteratorResult`:
  `return () { …; return { done: true, value: undefined }; }`.
* **An un-awaited close over a failing iterator is an unhandled
  rejection.** `iterator.return()` or `iterator[Symbol.asyncDispose]()`
  called without `await` (fire-and-forget, from another task, or before a
  loop's own `break`) now rejects when a `return()` fails. Node reports
  that as an unhandled rejection, which by default ends the process,
  exactly as for a native generator's `return()`. Await it, or attach a
  `.catch()`. A per-callback abort listener
  that calls `iterator.return()` is not affected: it is a second close on a
  `break` and resolves done.

### Async-generator callbacks in the default (unordered) mode

The unordered mode now steps each callback-returned iterator **one `next()`
at a time**, as `for await` does. v1 could have up to `bufferSize` `next()`
calls outstanding on one such iterator. Native async generators queue those
calls, so they saw no difference, but a hand-written iterator (a cursor
paginator, say) could serve the same page several times. That is fixed.
`mode: 'ordered'` (v1's `ordered: true`) steps one at a time as well, as it did in v1.

Two visible consequences:

* Results from different inputs that become ready at the same instant can
  be delivered in a different relative order than in v1.
* A hand-written iterator no longer receives `next()` calls after it has
  reported `done`, or after `return()` has been called on it. The exception
  is the one `for await` makes too: an iterator returned for several inputs
  is stepped once more for each later input, and receives `done`.

A callback-returned iterator that has settled but was never pulled when the
iterator closes is now `.return()`ed (v1 dropped it). For an async
generator the callback has not started, that is a no-op; for one it already
started, its `finally` now runs. The same holds for a callback-returned
iterator that is also a thenable when awaiting it throws or rejects: that is
a callback error, and the iterator is closed once the stream ends. A
thenable whose await settles (to data or to another iterator) is not
closed, in v1 or now: its resolution is what is delivered, and the thenable
itself is left as nested `for await` leaves it.
This also applies to an iterator the callback passes through from elsewhere:
returning an iterator from the callback hands it over to be closed. To keep a
shared iterator open after an early close, return a wrapper whose `return()`
does not forward to it.

The *source* is still pulled speculatively, with up to `bufferSize`
`next()` calls outstanding; a hand-written source that cannot tolerate that
should be wrapped in an async generator or used with `bufferSize: 1`. Even
at `bufferSize: 1` a close can call its `return()` while a prefetched
`next()` is pending (in the unordered and ordered modes); only the
async-generator wrapper serializes that as well.

## New in v2

* **Cancellation.** `options.signal` aborts consumption: the next `next()`
  rejects once with `signal.reason`, then the iterator is done. Every
  callback receives `(item, { signal })`; that signal is always present and
  aborts when the iterator closes for any reason.
* **`await using`.** The returned iterator implements
  `Symbol.asyncDispose`. (`return()` and `throw()` were already there in
  v1; the `mergeIterables` return type now declares them too, as
  `bufferedAsyncMap`'s already did.)
* **A cancel channel for live sources.** `input`, and each `mergeIterables`
  element, may be a function `(signal) => iterable` (in v1,
  `bufferedAsyncMap` threw a TypeError for it, and `mergeIterables`
  accepted it and failed with an unbranded TypeError at the first
  `next()`). It is called once, at construction, with the signal every
  callback receives, which aborts on every close, so a source blocked in
  `next()` waiting for data (a `tail -f`, a queue) can end that wait and the
  close completes with the source's `finally` run. A function that carries
  `Symbol.asyncIterator` or `Symbol.iterator` is still iterated, as in v1.
  See [Cancellation](README.md#cancellation).
* **`cleanupTimeout`.** Caps how long a close waits for a wedged source.
* **Error modes** via `errors`: `'fail-eventually'` (the default),
  `'fail-fast'` and `'fail-in-order'` (see below).
* **Dispatch modes** via `mode`, including the eagerly ordered mode with
  `lookahead` (see below).
* **Types.** `mergeIterables` accepts readonly arrays and `as const`
  tuples; a callback may return a plain value as well as a promise or an
  async iterable. `mergeIterables` infers its value type from the first
  element, so inputs with different value types need it spelled out:
  `mergeIterables<A | B>([inputOfA, inputOfB])`.

## The v2 options contract

### `mode`

```js
bufferedAsyncMap(input, callback, { mode: 'unordered' });       // default
bufferedAsyncMap(input, callback, { mode: 'ordered' });
bufferedAsyncMap(input, callback, { mode: 'eagerly-ordered' });
```

| `mode` | Dispatch | Delivery |
| --- | --- | --- |
| `'unordered'` (default) | concurrent | as results settle |
| `'ordered'` | concurrent for plain results; one async-generator callback at a time | source order |
| `'eagerly-ordered'` | concurrent, generators included | source order |

The boolean `ordered` option is a **deprecated alias** with unchanged
behaviour: `ordered: false` is `mode: 'unordered'`, `ordered: true` is
`mode: 'ordered'`. Passing both `mode` and `ordered` throws, even when they
agree. `lookahead` is valid only with `mode: 'eagerly-ordered'`.

### `errors`

| `errors` | Behaviour |
| --- | --- |
| `'fail-eventually'` (default) | Stop pulling once the first error is captured (in the ordered modes, when it reaches the delivery head), drain what is in flight (a pull in flight still dispatches its callback; no generator callback is stepped again), then throw (one error, or an `AggregateError`). |
| `'fail-fast'` | Commit to the first error **observed**, in any position: abort the per-callback signal, start no new work, discard results that have settled but not been delivered, reject once. |
| `'fail-in-order'` | Deliver the successful prefix in source order, then reject with the error of the earliest failing source position. Requires an ordered mode. |

Things to know:

* `errors: 'fail-in-order'` with the unordered mode throws at the call.
  Because unordered is the default, `{ errors: 'fail-in-order' }` on its
  own throws; pass `mode: 'ordered'` or `mode: 'eagerly-ordered'`. A
  wrapper that forwards `errors` and `mode` separately must forward both,
  or validate the pair itself.
* `'fail-fast'` discards values that had already been computed but not yet
  pulled, so how many values arrive before the rejection depends on how
  far the consumer lags. Use `'fail-in-order'` if every successful result
  before the failure must be seen: `'fail-eventually'` keeps pulling until
  the error is captured (in the ordered modes, until it reaches the
  delivery head), drains only the work already in flight, then throws, and
  in the unordered mode a later failure can cut an earlier generator short.
* Under `'fail-fast'` the chronologically first error observed wins, not
  the earliest in source order. It can only observe work that has run:
  under `mode: 'ordered'` a later generator callback is not started until
  it reaches the head, and in the unordered and ordered modes a
  callback-returned iterable is opened, and so can fail to open, only when
  it is pulled: a callback result whose `Symbol.asyncIterator` method
  throws or returns a non-object is committed under `'fail-fast'` only when
  the consumer pulls that slot (`'eagerly-ordered'` observes it at
  dispatch).
* Calling `return()` or disposing the iterator after an error has been
  committed, but before a `next()` has taken it, closes the iterator
  without surfacing that error. A per-callback abort listener that calls
  `iterator.return()` does exactly that, synchronously, inside the commit.
  A `next()` that has already taken the error rejects with it after
  cleanup, even if the iterator is closed while that cleanup runs. If the
  error matters, let a `next()` reach it before closing (so not from an
  abort listener): once the iterator is closed first, `next()` only
  resolves done.
* Committing to an error promptly is not the same as stopping work
  promptly. Callbacks are signalled, not killed, and the rejection is
  delivered only after sources and generator callbacks have been
  `.return()`ed; a generator stuck in an `await` that ignores its signal
  holds it up unless `cleanupTimeout` is set.

### Types

The options are exported as one type, `BufferedAsyncMapOptions`, a union
keyed on `mode`: `errors: 'fail-in-order'` without an ordered mode, and
`lookahead` without `mode: 'eagerly-ordered'`, are compile errors. A legacy
`{ ordered?: boolean }` bag still spreads into it. Passing both `mode` and
`ordered` is a runtime error only. A wrapper interface that declares its own
independent `mode`, `errors` and `lookahead` keys is not assignable to it
(some of its combinations throw): re-export `BufferedAsyncMapOptions`
instead.

### Not in v2

Renaming `bufferSize` to `concurrency` is deferred until after v2.
