# Upgrading from v1 to v2

> **Draft.** These notes are written ahead of the 2.0.0 release and are not
> final. Sections marked _(decided, not yet implemented)_ describe the agreed
> v2 contract; the code on this branch still uses the interim spellings
> (`ordered: true | 'eager'`, two error modes). Everything else describes
> behaviour that is already implemented and tested.

v2 keeps the two entry points, `bufferedAsyncMap()` and `mergeIterables()`,
and a v1 call with a well-formed async-function callback and no options
behaves the same. The changes below are the ones that can affect existing
code without a compile error.

## Requirements

* Node.js `^22.16.0 || >=24.0.0` (v1: `>=18.6.0`). `Symbol.asyncDispose` is
  used natively.
* TypeScript `>=5.9` for the bundled types.

## Changes that can alter the behaviour of existing v1 code

### `mergeIterables(inputs, { ordered: true })` now drains in input order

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

### Invalid options throw instead of being coerced

| Call | v1 | v2 |
| --- | --- | --- |
| `bufferSize: 2.5`, `0`, `-1` | accepted | `TypeError` (positive integer) |
| `ordered: 1`, `'yes'` | treated as truthy | `TypeError` |
| a string element in `mergeIterables` | merged char by char | `TypeError` |
| a non-iterable `mergeIterables` element | failed later, mid-stream | `TypeError` at the call |
| an unknown `errors` value, a non-`AbortSignal` `signal` | n/a | `TypeError` |

`mergeIterables` validates its array and every element when it is called,
not at the first `next()`.

### Non-`Error` rejections keep their value

A callback or source that rejects with a non-`Error` (`throw 'oops'`) still
surfaces as a wrapping `Error`, as in v1; the original value is now on its
`.cause`.

### Conformance with `for await`

These bring edge cases in line with what native `for await` does. They only
matter for hand-written iterators and exotic objects.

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

* `return()`, `throw()` and `[Symbol.asyncDispose]()` resolve only after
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

### Async-generator callbacks in the default (unordered) mode

The unordered mode now steps each callback-returned iterator **one `next()`
at a time**, as `for await` does. v1 could have up to `bufferSize` `next()`
calls outstanding on one such iterator. Native async generators queue those
calls, so they saw no difference, but a hand-written iterator (a cursor
paginator, say) could serve the same page several times. That is fixed.
`ordered: true` steps one at a time as well, as it did in v1.

Two visible consequences:

* Results from different inputs that become ready at the same instant can
  be delivered in a different relative order than in v1.
* A hand-written iterator no longer receives `next()` calls after it has
  reported `done`, or after `return()` has been called on it. The exception
  is the one `for await` makes too: an iterator returned for several inputs
  is stepped once more for each later input, and receives `done`.

The *source* is still pulled speculatively, with up to `bufferSize`
`next()` calls outstanding; a hand-written source that cannot tolerate that
should be wrapped in an async generator or used with `bufferSize: 1`.

## New in v2

* **Cancellation.** `options.signal` aborts consumption: the next `next()`
  rejects once with `signal.reason`, then the iterator is done. Every
  callback receives `(item, { signal })`; that signal is always present and
  aborts when the iterator closes for any reason.
* **`await using`.** The returned iterator implements
  `Symbol.asyncDispose`, and always has `return()` and `throw()`.
* **`cleanupTimeout`.** Caps how long a close waits for a wedged source.
* **Error modes** via `errors` (see below).
* **Eagerly ordered mode** with `lookahead` (see below).
* **Types.** `mergeIterables` accepts readonly arrays and `as const`
  tuples; a callback may return a plain value as well as a promise or an
  async iterable.

## The v2 options contract _(decided, not yet implemented)_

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
| `'fail-eventually'` (default) | Stop pulling after the first error, drain what is in flight, then throw (one error, or an `AggregateError`). |
| `'fail-fast'` | Commit to the first error **observed**, in any position: abort the per-callback signal, start no new work, discard results that have settled but not been delivered, reject once. |
| `'fail-in-order'` | Deliver the successful prefix in source order, then reject with the error of the earliest failing source position. Requires an ordered mode. |

Things to know:

* `errors: 'fail-in-order'` with the unordered mode throws at the call.
  Because unordered is the default, `{ errors: 'fail-in-order' }` on its
  own throws; pass `mode: 'ordered'` or `mode: 'eagerly-ordered'`.
* `'fail-fast'` discards values that had already been computed but not yet
  pulled. Use `'fail-in-order'` or `'fail-eventually'` if every successful
  result before the failure must be seen.
* Calling `return()` or disposing the iterator after an error has been
  committed, but before a `next()` has delivered it, closes the iterator
  without surfacing that error. Pull once more if the error matters.
* Committing to an error promptly is not the same as stopping work
  promptly. Callbacks are signalled, not killed, and the close still waits
  for sources to release unless `cleanupTimeout` is set.

### Not in v2

Renaming `bufferSize` to `concurrency` is deferred until after v2.
