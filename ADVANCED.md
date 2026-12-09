# Advanced semantics

The precise contracts behind the summaries in the [README](README.md).
Everything on this page is pinned by the test suite — section notes point at
the relevant spec files where it helps — except passages marked *(not
pinned)*, which describe current behaviour no test fixes, and those that say
an outcome is not specified.

## Construction and the prefetch model

**Construction starts work immediately.** Up to `bufferSize` items are pulled
from the source and their callbacks dispatched before the first `.next()` —
that is the prefetching the library exists for. Dispatching an
async-generator callback only creates the generator; its body runs when it
is first stepped. The unordered and ordered modes do that once the consumer
reaches the callback's result, so no generator body runs before the first
`.next()`; `'eagerly-ordered'` steps each one at dispatch, up to its
`lookahead`. Construct close to consumption, and pair early construction
with `await using` (or an explicit `return()`) so an error thrown between
construction and the loop doesn't strand in-flight work.

**Prefetching is speculative.** Up to `bufferSize` concurrent `next()` calls
can be in flight before an earlier one has resolved `done`. Once a
`{ done: true }` result *has* resolved, the source is never pulled again
(native `for await` parity — pinned by `test/basic.spec.js`). A pull issued
before that `done` resolved can still be answered: a misbehaving source that
answers it with a value after reporting `done` may have that value
delivered *(not pinned)*. Async-generator
sources handle the speculation natively: their request queue serializes the
calls, and they answer trailing pulls with `done` forever. A hand-rolled
iterator object that *throws* on concurrent or trailing `next()` calls should
use `bufferSize: 1` or be wrapped in an async generator (which restores the
serializing queue). `bufferSize: 1` keeps one `next()` in flight, but in the
unordered and ordered modes that one is a prefetch, so a `break` or other
close calls the iterator's `return()` while it is still pending (`for await`
never does); an iterator that cannot take a `return()` during a pending
`next()` needs the async-generator wrapper, whose queue holds the `return()`
until the `next()` settles.

**An early close drops what was prefetched.** Items already taken from the
source but not yet delivered when the iterator closes are dropped, up to
`bufferSize` of them, and their callbacks may already have run. A source
that cannot be re-read, such as a queue, loses those items *(not pinned)*.

**Very large buffers work, but are not free per pull.** Any positive integer
is accepted for `bufferSize`. The ordered modes wait on the head alone. The
unordered mode takes the earliest settled slot in the buffer, scanning from
the head, so a pull can pass over up to `bufferSize` slots that are still
pending when settlements are sparse: for example, when only the last of 64
callbacks has settled. The other costs of a huge buffer are the up-front
prefetch (`bufferSize` source pulls at construction) and, in
`'eagerly-ordered'`, retiring delivered lanes, which grows with the buffer. In the unordered mode a delivered slot far from the head is still spliced out
of the buffer arrays (only a slot near the head shifts the short prefix), so
sparse settlement deep in a huge buffer costs more per pull. `npm run bench`'s
`bufferSize` scaling groups show the per-pull cost on your own machine. `test/basic.spec.js`
pins that constructing a 20 000-slot buffer does not overflow the stack, and
`test/memory.spec.js` that draining an 8000-slot one stays far from
quadratic.

## Iterator-protocol details

**No two-way communication.** Values passed to `next(v)` are ignored —
buffering decouples consumer pulls from source pulls, so there is no
suspension point to resume with a value. `throw(err)` always terminates the
iterator; it is never forwarded to the source, so a source generator cannot
`try/catch` around its `yield` and recover.

**`return(value)` matches `AsyncGenerator.prototype.return`.** It resolves to
`{ done: true, value }`, awaits a thenable `value` so the result never holds
a pending promise, and still runs cleanup if that await rejects. The iterator
closes *synchronously* when `return()` is called: a `next()` called after it
resolves `{ done: true }`, and the source is not pulled during the await
window. A `next()` called before `return()`, in the same tick, while a value
is already buffered may resolve that value or `{ done: true }`; which one
depends on the mode and the timing and is not specified. Today only the very
first pull of `'eagerly-ordered'` delivers it, as a native generator would
(that mode's first step runs synchronously); a chained `next()`, issued
behind an earlier pull, resolves done in every mode.

**Closing closes everything at once, and surfaces a `return()` error like
`for await`.** A close calls the `return()` of the source and of every live
iterator a callback returned without waiting for one before calling the
next, then waits for all of them; the order of those calls is not
specified. When one of them rejects (or resolves to a non-object, which is a
`TypeError`, as in a native close), the close behaves like a native
`for await` that `break`s:

* A plain close that is the first close (a `break`, `return()` or
  `[Symbol.asyncDispose]()`, so also `await using`) rejects with the first
  error in close order: callback-returned iterators newest first, the source
  last, the order nested `for await` loops close in. Every iterator is still
  closed, and there is no `AggregateError`. A second close, a waiting
  `next()` and every later `next()` resolve done.
* A completion already under way keeps its own reason, and the `return()`
  error is dropped: `throw(err)` rejects with `err`, a loop body that throws
  rejects with its error, and `return(promise)` whose argument rejects
  rejects with that reason.
* The close resolves done, without the error, while something else is being
  delivered or has been: an abort (taken by a `next()` or still pending), an
  aborted `options.signal`, a committed `'fail-fast'` or `'fail-in-order'`
  error, or a captured `'fail-eventually'` error. A `'fail-eventually'`
  error that has settled but that no `next()` has reached yet is not
  captured, so the close still rejects, as nested `for await` does.
* A close cut short by `cleanupTimeout` resolves done, and so does a close
  whose only failures come from iterators closed outside that batch: a
  callback that settles to an iterator during or after the close, a
  callback result that was never consumed (unordered and ordered modes; an
  eagerly-ordered lane starts its iterator at once, so that iterator is live
  and its error counts), or a generator closed early after an error (see [Errors in depth](#errors-in-depth)).
* A stream that runs to the end calls no `return()`, so nothing surfaces.

A `return()` or dispose that is not awaited, over an iterator whose
`return()` fails, is an unhandled rejection, as with a native generator.
A per-callback abort listener that calls `iterator.return()` is safe: on a
`break` it is a second close and resolves done, and inside a commit the
error is swallowed.

**Concurrent `next()` calls are queued.** Overlapping `next()` calls are
chained — native AsyncGenerator's request-queue behaviour — so each call
resolves a distinct result in pull order, which is what makes the iterator
safe to share between concurrent consumers. A rejected pull does not poison
later calls: the next call observes the post-rejection state (usually
`{ done: true }`).

**Same-realm instances are assumed, and non-`Error` throws are normalized.**
`options.signal` must be an `AbortSignal` from the current realm
(`instanceof` check), and error identity (fail-fast, single-error
fail-eventually) assumes errors are same-realm `Error` instances. Anything
else — a cross-realm error (`node:vm`, some worker setups), `throw 'oops'`,
`throw 42`, a bare `Promise.reject()` — is normalized into a fresh `Error`
with a context-specific message (`Unknown callback error`,
`Unknown iterator error`, …) and the original value preserved on `.cause`
(omitted when the thrown value was nullish, which carries no information).
That includes values whose brand check itself throws — a revoked Proxy, a
Proxy with a throwing `getPrototypeOf` trap: the value is attached as
`.cause` as-is, never read or stringified.
A consumer matching on a non-`Error` sentinel should check `.cause`.

## Ordered mode

There are two ordered modes, `mode: 'ordered'` and `mode: 'eagerly-ordered'`;
both deliver in source order. The deprecated boolean `ordered: true` is
exactly `mode: 'ordered'` (and `ordered: false` is `mode: 'unordered'`);
passing both `mode` and `ordered` throws, even when they agree, so that an
edit to one can never silently disagree with the other.

`mode: 'ordered'` changes *delivery* order, not *dispatch* — **for plain-value
callbacks.** Their callbacks still run concurrently up to `bufferSize`, and
each result is delivered once every earlier item's result has been delivered,
so a slow first item head-of-line blocks the *results*, not the *work* (the
timing spec in `test/values.spec.js` pins that a full ordered run of
plain-value callbacks completes in roughly the longest item's time plus the
tail, not the serial sum). That holds only within the buffer: while the head
is pending at most `bufferSize` callbacks run, since the buffer refills only
as results are delivered *(not pinned)*.

**Async-generator callbacks are the exception.** In ordered mode the buffer
always feeds from the current sub-iterator rather than load-balancing, so a
generator callback runs strictly one at a time — `bufferSize` buffers the
undispatched generators but does not step them concurrently, and a slow first
item blocks the *work*, not just the results (the serial timing is pinned by
the nested-ordered spec in `test/values.spec.js`). Values are still delivered
contiguously and in source order: everything item N's generator yields comes
before anything from item N+1. If you need concurrent execution *and*
source-order delivery, use `mode: 'eagerly-ordered'` (below), or return a value
(such as an array) from the callback rather than yielding from a generator.

For plain-value callbacks the two ordered modes differ only in buffering.
Prefer `'eagerly-ordered'`; pick `'ordered'` only when generator callbacks
must not overlap.

Abort delivery and the error modes follow the same contract in every mode
(pinned by `test/abort.spec.js`, `test/errors-fail-fast.spec.js`,
`test/errors-fail-in-order.spec.js` and `test/errors-fail-eventually.spec.js`);
what differs is which work exists to observe — see
[Errors in depth](#errors-in-depth).

### `mode: 'eagerly-ordered'` — concurrent dispatch, in-order delivery

`mode: 'eagerly-ordered'` delivers in strict source order like `mode: 'ordered'`, but
dispatches callbacks — **including async-generator callbacks** — concurrently
up to `bufferSize`. It is the mode to reach for when you need deterministic
output *and* fan-out concurrency (e.g. a generator callback whose expensive
work happens before its first `yield`). `test/eager.spec.js` pins that a
generator workload reaches `bufferSize` concurrent callback bodies here while
`mode: 'ordered'` stays serial, and that both deliver the identical ordered
sequence.

Concurrency is bounded twice: at most `bufferSize` source items are in flight,
and each not-yet-at-head item may buffer at most `lookahead` values ahead of
delivery (the `lookahead` option, default 1). A non-head generator — even an
unbounded one — is therefore stepped up to `lookahead` times and then paused
until it reaches the delivery head, so total buffering stays bounded at
`bufferSize × lookahead` regardless of generator length. Values are streamed one
at a time as the head lane produces them; the mode never buffers a whole
generator's output.

**`lookahead` trades memory *and* critical-path priority, not the head's own
concurrency.** Buffers and step-slots are per-lane and independent, so the head
is never starved — raising `lookahead` only lets *non-head* lanes run further
ahead speculatively. The default of 1 captures the win for the common shape,
where the expensive work is before the first yield. A larger value helps a deep
per-item pipeline (e.g. paginated fetches whose cost is spread across yields),
but it costs memory, wastes more speculative work if the consumer stops early,
and — because a non-head lane then holds shared external resources (a threadpool,
a connection pool) for longer — can delay the head's sustained throughput under
contention. `lookahead` is only accepted with `mode: 'eagerly-ordered'` (it throws
otherwise); for controlling contention, reach for `bufferSize` instead.

**A generator that holds a resource across `yield` can deadlock this mode.** A
non-head lane that has used up its `lookahead` is parked: it is not stepped
again until it reaches the delivery head. If its generator holds a lock or a
pool slot across that `yield`, and an earlier item needs the same resource,
the head waits for the resource and the holder waits for the head, for ever.
Measured with a lock taken before the first `yield` and released in `finally`,
a later item taking it first: it happens exactly when `bufferSize` is at least
2 and `lookahead` is at most the number of yields the lock is held across,
whether or not another item fails. An error does not break it under
`'fail-eventually'` or `'fail-in-order'`, which reach an error only at the
delivery head, behind the stuck lane; under `'fail-fast'` it does, but only
once the failing item has been dispatched, within `bufferSize` of the head.
Ways out: don't hold a resource across `yield` (acquire and release between
them); set `lookahead` larger than the number of yields it is held across; use
`bufferSize: 1`; or use `mode: 'ordered'`, which starts a generator only
once the one before it has ended, or `'unordered'`, which keeps stepping every
generator it has started. These hold with an error in play too, since a
generator that an error leaves unstepped is closed as soon as no step is in
flight on it (see the drain mechanics under
[Errors in depth](#errors-in-depth)). An external abort recovers a stream that is stuck:
the close `return()`s the parked generator, whose `finally` releases the
resource *(not pinned)*.

**At `lookahead: 1` only the work up to each first yield parallelises.** Every
lane is stepped once as it is admitted, so per-item work *before* the first yield
runs concurrently across `bufferSize` lanes — the shape the default is chosen
for. Work *after* the first yield behaves differently: a non-head lane runs one
value ahead and then parks until it reaches the head, so that part is paid
serially at the head and raising `bufferSize` does not speed it up.

A generator whose cost is spread across its yields therefore lands in between —
faster than `mode: 'ordered'`, because its first page still fans out, but flat in
`bufferSize`. Measured on 8 items × 2 pages × 40 ms: `mode: 'ordered'` 652 ms;
eager at `lookahead: 1` 365 ms at `bufferSize` 2, 6 and 12 alike. In the limiting
case where the first yield is free and *all* cost falls between yields, eager at
`lookahead: 1` matches `mode: 'ordered'` exactly (324 ms either way). Raise
`lookahead` to spend memory on that inter-yield concurrency, treating
`bufferSize × lookahead` as a budget in values. The budget is a real ceiling: for
a very-long or unbounded spread-cost generator no `lookahead` both bounds memory
*and* recovers full concurrency, so where out-of-order delivery is acceptable
reach for `mode: 'unordered'` there instead.

Ordering, abort delivery and the error modes follow the same rules as
`mode: 'ordered'`. Under `fail-in-order` a generator's already-buffered
values are delivered before its own later error; under `fail-fast` the first
error observed in any lane wins at once (a later lane's failure is not held
behind a slow head, which is the point of the mode for fan-out pipelines);
and after a `fail-eventually` capture no lane is stepped again (the same stop
`mode: 'ordered'` applies to its feed). One drain-size caveat follows from the
dispatch being eager: work already *started* before the capture still drains,
so a `fail-eventually` drain can surface values `mode: 'ordered'` — having
never started them — would not. The stop policy is identical; the in-flight
set it applies to is larger.
Lane ordering relies on the source answering `.next()` in FIFO order; a
hand-rolled iterator that does not should use `bufferSize: 1` or be wrapped in
an async generator (the same caveats as the prefetch model above).


## Cancellation in depth

**The exactly-once rejection contract.** When `options.signal` aborts, the
abort is taken by the first `iterator.next()` that reaches it: one already
waiting, which the abort wakes, or the next one called. That `next()` rejects
with `signal.reason` — exactly once, identity preserved — after cleanup (see
below), even if the iterator is closed while that cleanup is still running;
the close itself resolves done. Every later call resolves
`{ done: true, value: undefined }`. One exception: `return()` / `throw()` /
`Symbol.asyncDispose` that closes the iterator *before* a `next()` takes the
abort *suppresses* it — a later `next()` resolves done instead of rejecting
through an iterator the consumer already chose to close. This matches native
`AsyncGenerator` behaviour. A `next()` that is already waiting takes the abort
asynchronously, a microtask or two after `abort()`, so a close issued in the
same tick as `abort()` comes first: the abort is suppressed and the waiting
`next()` resolves done. How long that window lasts is not specified, and it
may differ by mode and by the iterator's state; to observe the abort, let the
waiting `next()` settle before closing. (Pinned per mode by
`test/abort.spec.js`.)

**An abort that lands with a value already buffered.** Which pull takes the
value and which the abort is not specified. Today, with two `next()` calls
waiting, every mode rejects the first with the reason and drops the buffered
value; only on the very first pull does `'eagerly-ordered'` deliver the value
first and reject the second. Either way the abort is delivered exactly once.

**Pre-aborted signals.** If `options.signal` is already aborted at
construction time the source is never read (a function input is still
called, with its signal already aborted), and the first `next()` rejects
with `signal.reason` (subject to the same explicit-close suppression).

**Delivery waits for cleanup.** The rejecting `next()` only settles after the
source's `.return()` — its `finally` blocks — has run, the same guarantee
`for await` / `await using` give you on normal completion. If the source
might hang inside `.return()` (a `finally` awaiting an unsettled promise),
set `cleanupTimeout` to bound the wait. The same wait holds a source that
is waiting for data: an async generator runs `return()` only after its
pending `next()` settles, and the library nearly always has a prefetched
`next()` pending, so every close of a live source (a tailed file, a queue)
handed over as a plain iterable waits for its next item *(not pinned)*.
`cleanupTimeout` bounds that too, though the source's `finally` then runs
only once that step settles. The prompt close is the cancel channel below.
The timeout *races* the cleanup, it does not cancel it: the pending source
promises are abandoned (promises are not cancellable), but the consumer
unblocks. The internal timer is cleared as
soon as cleanup wins, so a prompt close doesn't keep the event loop alive for
the rest of the window.

**The cancel channel: a function input.** `input` may be a function
`(signal) => iterable` (and so may each `mergeIterables` element). It is a
function carrying neither `Symbol.asyncIterator` nor `Symbol.iterator` (the
same two GetMethod reads as for any input; one carrying either is iterated,
and a non-callable member still throws). It is called exactly once, with
`this` undefined, synchronously at construction, after the callback and the
options have been validated: with the library's internal signal, the one
every callback receives. That signal aborts at the start of every close —
`break`, `return()`, `throw()`, dispose, an external abort, a committed
`'fail-fast'` or `'fail-in-order'` error — and at the end-of-stream cleanup;
it is already aborted when `options.signal` was. So a live source wired to it
can end a `next()` blocked on data (reject it, or resolve it done), the
`return()` queued behind that step runs, the source's `finally` runs, and the
close completes without a timeout. The function must return the iterable
synchronously: a throw, or a result that is not an async iterable, iterable
or array (a promise, a string, a bare function), throws from the constructor
itself, after the signal it was handed has been aborted (which also detaches
the library from `options.signal`). `mergeIterables` calls its function
elements once each, in array order, at construction, all with that one
signal: an element past the open-input cap has been called but is started
(its `Symbol.asyncIterator` called) only when a slot frees, and if the merge
closes first only the signal reaches it — it is never `return()`ed, as an
unstarted plain element is not. A captured `'fail-eventually'` error does not
abort the signal (see [Errors in depth](#errors-in-depth)). (Pinned per mode
by `test/cancel-channel.spec.js`.)

**A close re-entered from cleanup waits for that same cleanup.** Closing runs
foreign code synchronously — per-callback abort listeners fire, the source's
`.return()` is called — and a `return()` / `throw()` / dispose issued from
inside that code resolves only once the cleanup it re-entered has settled,
exactly like every other closer. A `.return()` that *awaits* its own close
(a source or sub-iterator whose `.return()` blocks on `iterator.return()`) is
a self-dependency: cleanup awaits that `.return()` and the `.return()` awaits
cleanup, so it never settles — as with a native `AsyncGenerator` awaiting its
own `return()`. `cleanupTimeout` is the escape hatch for such a source. An
abort listener that awaits `iterator.return()` does not deadlock: event
dispatch never awaits a listener, so cleanup does not wait on it.

**No new callback work starts after close.** A source pull already in flight
when the iterator closes may still settle with an item afterwards; that item
is dropped without invoking the callback — in every mode. Closing cancels
not only the delivery of results but also the dispatch of work that has not
yet started; only callbacks already running continue (see the per-callback
signal notes below). The same holds from the moment an abort or a
`fail-fast` error is committed, before anything is delivered, and once
`fail-in-order` has observed a failure for a pull whose item lies past the
failing position (a pull in flight for an earlier item still dispatches: a
source may answer `next()` out of call order). A `fail-eventually` *capture* is not a close — items already in flight when an
error is captured still dispatch and their values drain, as described under
"Errors in depth". (Pinned by `test/return.spec.js` and the post-close specs
in `test/eager.spec.js`.)

Nor is an iterator acquired after close: a callback result that settles once
the iterator is closing has `.return()` called on it only if it is itself an
iterator (it has a callable `next`). Its `Symbol.asyncIterator` is never
called, so an iterable that *wraps* an already-running iterator (`{
[Symbol.asyncIterator]: () => runningGenerator }`) leaves that iterator
unclosed — close it from the callback's `signal` instead *(not pinned)*.

**Abort/error precedence.** The first committed reason wins, exactly once.
A `fail-fast` error commits the moment it is observed, so an abort landing
after that is a no-op, and an abort landing before it wins and the error is
discarded. Errors that are not committed lose to an abort: if the signal
aborts while `fail-eventually` errors sit captured, or while a
`fail-in-order` failure is still behind the delivery head, the consumer sees
`signal.reason`. (Pinned by `test/errors-fail-fast.spec.js` and
`test/errors-fail-in-order.spec.js`.)

**Per-callback signal timing.** The `{ signal }` passed to every callback is
always present — an internal `AbortController` is minted per call even with
no `options.signal` — and aborts on iterator close: `return()`, `throw()`,
`Symbol.asyncDispose`, external abort, the first observed `fail-fast` error
(with that error as its reason, before anything is pulled), the consumer
reaching a `fail-in-order` failure, or end-of-stream cleanup after natural
exhaustion. Callbacks observe
`signal.aborted === true` within one microtask of the close. They continue
running (promises are not cancellable) until they reach an `await` of
something signal-aware (`fetch`, `undici`, …) or voluntarily exit on a
`signal.aborted` check. (Pinned by `test/per-task-signal.spec.js`.)

## Errors in depth

**`'fail-eventually'` drain mechanics.** After the first captured error no
new items are pulled, and no generator callback or callback-returned
iterator is stepped again, in any mode. Items already in flight drain: a
source pull already in flight still dispatches its callback, their
successful values still surface, and further errors among them are captured
too. This
is not a successful-prefix guarantee: in the unordered mode a later item's
failure, captured first, cuts short an earlier generator's remaining values.
Use `'fail-in-order'` when the successful prefix matters. When the
buffer empties, one captured error is thrown directly (identity preserved);
two or more are wrapped in an `AggregateError` in capture order. In-flight
callbacks may still complete in the background after capture — wrap the
callback in `try/catch` for per-item isolation.

A started generator or other callback-returned iterator that is not stepped
again is closed at the capture: `return()`ed as soon as no step is in flight
on it, not at the end of the drain, so its `finally` runs then (an error
from that `return()` is not surfaced). (The ordered
mode never has one: a capture finds its one running generator ended or
failed, and it closes the ones it has not started at cleanup.) A generator holding a
lock across a `yield` would otherwise keep it from a step the drain waits on.
Values it produced before the capture are still delivered, and its per-callback
signal still aborts only when the stream closes. (Pinned by
`test/errors-fail-eventually.spec.js`.) The source is the exception: a source
blocked in `next()` holds the drain, which waits for that pull, and
`cleanupTimeout` bounds only the close after the drain. So a
`'fail-eventually'` error over a live source with no more data leaves `next()`
pending, with or without `cleanupTimeout` (v1 does the same), and with or
without a cancel channel: a capture is not a close, so the signal stays
unaborted until the drain ends. For live sources use `'fail-fast'` (or
`'fail-in-order'`) with a [cancel channel](#cancellation-in-depth), whose
committed error aborts the signal *(not pinned)*.

**`'fail-fast'` mechanics.** Mirrors `Promise.all`, and is producer-driven:
the error is committed where it is first observed — a source pull, a
callback, a generator callback's step, an eagerly-ordered lane — whether or
not anyone is pulling, and in any position. The commit aborts every
per-callback signal with the error, wakes a waiting `next()`, stops all
pulling and dispatching (a pull still in flight lands and is dropped), and
discards values that settled but were not delivered. The next `next()`
rejects with the original error (no wrapping), once; later calls resolve
done. The source's `.return()` runs exactly once. Also like `Promise.all`,
exactly one error owns the rejection: the chronologically first observed
error wins, not the earliest in source order, and a second error, or one
that lost to an abort, is discarded. How many values arrive before the
rejection depends on how far the consumer lagged; use `'fail-in-order'`
when the successful prefix matters (`'fail-eventually'` stops pulling only
once the error is captured, then drains only the work already in flight and
throws).

Observation needs work that has run. Under `mode: 'ordered'` a generator
callback is not started until it reaches the head, so a later generator's
error is never produced early; `fail-fast` there covers the source, plain
callbacks and the current generator. In the unordered and ordered modes a
callback-returned iterable is opened only when the consumer takes it, so an
error thrown by opening it (a throwing or non-object
`[Symbol.asyncIterator]()`) is observed on that pull. The eagerly-ordered
mode opens it at dispatch.

**Prompt commit, not prompt delivery.** The rejection is delivered after
cleanup, like every close: sources and generator callbacks are `.return()`ed
first. A generator callback stuck in an `await` that ignores its signal
queues that `.return()` behind its pending `next()`, so the rejection waits
for it; `cleanupTimeout` caps the wait. Forward the per-callback `signal` into
whatever the callback awaits to keep delivery prompt too. Commit itself
waits in one case: in the unordered and ordered modes, a callback result
whose `Symbol.asyncIterator` method throws or returns a non-object is only
observed when its slot is pulled, so `fail-fast` commits that error on that
pull rather than ahead of the consumer (`'eagerly-ordered'` observes it at
dispatch).

**A close before a `next()` takes the error swallows it.** A committed error
is taken by the first `next()` that reaches it: one already waiting, which
the commit wakes, or the next one called. `return()`, `throw()` or dispose
that closes the iterator before then closes it without surfacing the error
(or a `return()` error of that close), exactly as an explicit close
suppresses an undelivered abort; after that,
`next()` only resolves done. That includes the synchronous case: a
per-callback abort listener that calls `iterator.return()` runs inside the
commit, before any `next()` can take the error, so the consumer never sees
it. Once a `next()` has taken the error, it rejects with it after cleanup,
even if the iterator is closed while that cleanup is still running; the
close itself resolves done. To observe the error, let a `next()` reach it
before closing (so not from an abort listener). Which comes first for a
`next()` and a close issued in the same tick is not specified.

**`'fail-in-order'` mechanics.** For the ordered modes only. The successful
prefix is delivered in source order, then the error of the earliest failing
source position, once; nothing after it is delivered, drained or aggregated.
The rules at the failure boundary:

* Admission stops at the first observed failure: no further source item is
  pulled. An item whose pull was already in flight is dispatched if it lies
  before the failing position (a source may answer `next()` out of call
  order) and dropped if it lies past it.
* Positions before the boundary keep running: in the ordered mode the head
  generator keeps being stepped; in the eagerly-ordered mode lanes before
  the boundary keep stepping, within their `lookahead`.
* Eagerly-ordered lanes past the boundary are no longer stepped (a step
  already in flight completes), and a late callback result past it is never
  opened. A lane's iterator is `.return()`ed once no step is in flight on it,
  every lane up to the boundary has dispatched, and none of them holds the
  same iterator, so a generator holding a resource the head needs releases
  it; an earlier lane may still be delivering from that iterator, or may
  still settle to it. A late result is `.return()`ed at cleanup. So a
  callback before the boundary that has not settled yet, and waits for a
  resource a lane past the boundary holds, still deadlocks the stream: that
  lane is closed only once the callback has settled. `'fail-fast'` closes
  every lane at the first error instead *(not pinned)*.
* The boundary moves earlier when an earlier position fails later.
* A source-pull failure takes the position of the item it would have been.
* Nothing is aborted until the consumer reaches the boundary: then the
  per-callback signals abort with the error, cleanup runs, and the error is
  delivered. Until then an external abort wins, and a close commits
  nothing: the iterator closes and `next()` only resolves done. The
  `next()` that reaches the boundary commits the error and takes it in one
  step, so it rejects after cleanup even if the iterator is closed while
  that cleanup runs. The one way a close swallows a committed error is from
  inside the commit: a per-callback abort listener that calls
  `iterator.return()` closes the iterator before that `next()` takes the
  error, as under `fail-fast`.

In the ordered mode, where only the head generator runs, this is
`fail-eventually`'s first error without the drain or the aggregation.
(Pinned by `test/errors-fail-in-order.spec.js`.)

**Malformed results are stream errors.** A source or sub-iterator `next()`
that resolves to a non-object — or a result object whose `done`/`value` reads
throw (hostile getters, Proxy traps) — surfaces through the configured error
mode like any other stream error, identity preserved where an `Error` was
thrown. The offending iterator is still `.return()`ed during cleanup, exactly
once. Results are otherwise read exactly as `for await` reads them: only the
`done` / `value` gets — other Proxy traps (`has`, `ownKeys`, …) are never
consulted, so a valid result whose other traps throw iterates normally — and
a promise returned by `next()` or `.return()` is awaited the way `for await`
awaits it: a native promise (one whose `constructor` is the intrinsic
`Promise`) is adopted without invoking an own `then` override on it, while a
promise subclass or a promise from another realm may go through thenable
adoption, which may invoke its `then` — in both cases exactly as `for await`
does. (Pinned by `test/hostile-results.spec.js`.)

## Memory guarantees

Long-lived / unbounded streams retain ~0 bytes per item: a pull waits on a
fresh, collectable "park" promise instead of one long-lived abort promise
(the [nodejs/node#51452](https://github.com/nodejs/node/issues/51452)
retention pattern), and exactly one abort listener exists per iterator,
detached on close. `test/memory.spec.js` is the regression guard.

That holds while a callback is stalled, too. In the unordered mode each slot
reports its own settlement once, and a pull never attaches anything to a
slot that is still pending, so a callback that hangs for the whole stream
costs its one buffer slot and nothing per pull. (A stalled slot does still
occupy one of the `bufferSize` slots — bound a callback that can hang with a
timeout or the per-callback `signal`.)

A long run of items that deliver nothing — an async-generator callback used
as a filter, yielding for few items — retains nothing per skipped item in any
mode (also guarded by `test/memory.spec.js`).
