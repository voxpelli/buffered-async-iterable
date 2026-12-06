# The test suite

What the suite promises to guard, where each promise is tested, and what no test may assert. Behaviour falls in three kinds:
- **pinned**: the contract map below;
- **deliberately open**: undecided, so no test may fix it;
- **unspecified**: current behaviour that may change, so no test may assert it either.

`test/readme.spec.js` checks that every `<file>.spec.js: <title fragment>` reference below still names a spec title in that file. Rename a spec and this page in the same commit.

## Pinned: the contract map

Tiers: **E** example specs; **G** generated (fast-check properties), both on every `npm test`; **M** memory and GC guards; **D** the reference differential (pinned cases on every `npm test`, a full run against a reference build on demand).

| ID | Promise | Tested in | Tier |
|---|---|---|---|
| C-OPT-1 | Bad arguments and options throw a TypeError at construction; explicit `undefined` is omitted | `basic.spec.js: should throw when provided bufferSize`, `options.spec.js: treats an explicit undefined as omitted`, `abort.spec.js: throws TypeError when signal is not an AbortSignal` | E |
| C-OPT-2 | Input dispatch follows GetMethod: async preferred, sync fallback, member read once | `basic.spec.js: should prefer async iteration`, `basic.spec.js: should read the Symbol.asyncIterator member exactly once` | E |
| C-OPT-3 | `ordered: true` is `mode: 'ordered'` | `options.spec.js: the deprecated ordered alias` | E |
| C-TYPE-1 | The emitted `.d.ts` types the options and the input as documented | `type-contract.spec.js: types the options and the input as documented` | E |
| C-IN-1 | A function input (the cancel channel) is called once at construction with the callbacks' signal; a live source blocked in `next()` closes promptly on every close path | `cancel-channel.spec.js: completes promptly and the source`, `cancel-channel.spec.js: calls the input exactly once`, `cancel-channel.spec.js: construction-time validation` | E |
| C-ORD-1 | `unordered` delivers by completion; already-settled slots come in buffer order | `values.spec.js: should be out of order as standard`, `values.spec.js: takes already-settled slots in buffer order` | E |
| C-ORD-2 | The ordered modes deliver in source order, nested values in place | `values.spec.js: should ensure in order when requested`, `eager.spec.js: delivers in strict source order`, `properties-modes.spec.js: delivers exactly what each mode` | E G |
| C-ORD-3 | At most `bufferSize` callbacks run; `ordered` runs generator callbacks one at a time; `eagerly-ordered` buffers at most `lookahead` values ahead | `values.spec.js: should run async-generator callbacks serially`, `eager.spec.js: respects a custom lookahead` | E |
| C-ORD-4 | Nothing is lost or over-pulled while the consumer pauses | `values.spec.js: should not lose any values if paused`, `values.spec.js: should give back pressure` | E |
| C-PULL-1 | An iterator is never pulled after its done was observed | `basic.spec.js: should not pull the source again once done has been observed` | E G |
| C-PULL-2 | Each callback-returned iterator gets one `next()` at a time, in every mode | `basic.spec.js: steps a callback-returned iterator one next() at a time`, `eager.spec.js: one iterator returned for several items`, `zoo-contracts.spec.js: is stepped one next() at a time` | E |
| C-PULL-3 | Nothing new starts after close, a pending abort, or a committed or captured error | `return.spec.js: should not dispatch the callback for a source pull that settles after close`, `abort.spec.js: steps no callback-returned iterator again`, `errors.spec.js: should not step a callback-returned iterator again` | E |
| C-PULL-4 | Step and close results settle exactly as for-await's Await does | `hostile-results.spec.js: step and close results settled like for-await` | E |
| C-DEL-1 | A clean drain delivers every produced value exactly once | `values.spec.js: should return all values from the original AsyncIterable`, `properties.spec.js: differential` | E G |
| C-DEL-2 | After a terminal outcome every pull resolves done; at most one rejection | `abort.spec.js: exactly one .next() rejects with reason`, `properties.spec.js: delivers exactly the committed rejection` | E G |
| C-ERR-1 | Rejections become Errors; an Error keeps its identity | `values.spec.js: should normalize a non-Error rejection`, `hostile-results.spec.js: hostile thrown values` | E |
| C-ERR-2 | fail-eventually drains, then throws one error as-is or 2+ as AggregateError | `errors.spec.js: should reject with AggregateError`, `errors-fail-eventually.spec.js: drains and throws exactly as pinned` | E G |
| C-ERR-3 | fail-fast commits at the first observed error, aborts siblings, discards undelivered values | `errors-fail-fast.spec.js: commits at the first observed error` | E G |
| C-ERR-4 | fail-in-order delivers the successful prefix, then the earliest failing position | `errors-fail-in-order.spec.js: delivers the successful prefix` | E G |
| C-ERR-5 | Which error wins when two items fail, per mode × policy | `eager.spec.js: which error wins`, `errors-fail-fast.spec.js: delivers the chronologically first observed error` | E |
| C-ERR-6 | Malformed results and malformed fan-outs are stream errors under the policy | `eager.spec.js: error & malformed-result handling`, `hostile-results.spec.js: delivers the re-read error through the policy` | E |
| C-ABT-1 | An external abort rejects one pull with `signal.reason`, then done; a pre-aborted signal pulls nothing | `abort.spec.js: parked .next() rejects with signal.reason`, `abort.spec.js: pre-aborted signal` | E G |
| C-ABT-2 | The first committed shutdown wins (abort, fail-fast error, drain, explicit close) | `abort.spec.js: suppresses an undelivered abort`, `errors-fail-fast.spec.js: a later external abort does not replace a committed error` | E G |
| C-ABT-3 | One abort listener per call: the external one is removed on close, the callback signal carries one | `abort.spec.js: detaches its external-signal abort listener`, `per-task-signal.spec.js: keeps exactly one abort listener` | E |
| C-ABT-4 | An abort cancels consumption, not callback work | **gap: no direct spec** | - |
| C-SIG-1 | The callback always gets `{ signal }`; it aborts on close, abort or a committed error, never mid-flight on natural end | `per-task-signal.spec.js: in-flight callbacks observe signal.aborted=true`, `per-task-signal.spec.js: in-flight callbacks do NOT observe signal.aborted=true on natural source exhaustion` | E |
| C-CLS-1 | `return(value)` behaves like `AsyncGenerator.prototype.return` | `return.spec.js: should resolve return(value) to { done: true, value }`, `properties.spec.js: protocol` | E G |
| C-CLS-2 | `throw(err)` rejects with err and closes; dispose is `return()`; `break` closes | `throw.spec.js: throw(err) rejects with err`, `dispose.spec.js: dispose should run the same cleanup as return()`, `return.spec.js: should be called when a loop breaks` | E |
| C-CLS-3 | Every iterator still open at close is `return()`ed exactly once, never one that finished | `zoo-contracts.spec.js: a break closes every open iterator exactly once`, `return.spec.js: does not call return() on a source that has already reported done` | E |
| C-CLS-4 | Every closer and parked pull settles only after cleanup has, re-entrant closes included | `return.spec.js: reentrant close from foreign code run by cleanup`, `dispose.spec.js: dispose waits for a cleanup started` | E |
| C-CLS-5 | `cleanupTimeout` races cleanup without cancelling it; the default waits; its timer is cleared | `abort.spec.js: cleanupTimeout caps the wait`, `abort.spec.js: cleanupTimeout clears its timer` | E |
| C-CLS-7 | The first plain close rejects with a `return()` error unless another completion is pending (native parity, decided) | `return-errors.spec.js: a plain first close surfaces the return() error`, `return-errors.spec.js: a pending completion wins`, `return-errors.spec.js: stays swallowed` | E |
| C-CLS-8 | An iterator with no `return` member closes cleanly | `return-errors.spec.js: should resolve a break over a source with no return() at all`, `zoo-contracts.spec.js: a break closes every open iterator exactly once` | E |
| C-LIVE-1 | A generator abandoned at an error is closed early, so a lock it holds cannot hang the drain | `errors-fail-eventually.spec.js: a generator abandoned at the capture`, `errors-fail-in-order.spec.js: closes a lane past the boundary that holds a resource the head needs`, `zoo-contracts.spec.js: lock-holding generators under an error still terminate` | E |
| C-FAN-1 | Only a directly returned async iterable fans out (callable and thenable hybrids too) | `values.spec.js: should handle nested async generator values`, `hostile-results.spec.js: fans out a callable callback result` | E |
| C-FAN-2 | A running thenable that settles is left open; one whose await throws is closed once | `zoo-contracts.spec.js: delivers a running thenable`, `hostile-results.spec.js: a callback result that is a running iterator and a thenable` | E |
| C-EAG-1 | `eagerly-ordered` lanes: re-entrant `next()` keeps one consumer; an abort inside `next()` still wakes it | `eager.spec.js: re-entrancy`, `eager.spec.js: rejects with the abort reason when the source aborts synchronously` | E |
| C-MRG-1 | `mergeIterables` validates at call time, forwards options, exposes dispose | `values.spec.js: validates the input array and its elements at call time`, `values.spec.js: forwards options.signal` | E |
| C-MRG-2 | The open-input cap (decided: kept): at most `bufferSize` inputs open; past it an input is not started until a slot frees | `values.spec.js: starts an input past bufferSize endless open inputs` | E |
| C-HOS-1 | Buffer slots never reject; no foreign value spoofs the internal error brand | `hostile-results.spec.js: is not fooled by a Proxy has-trap`, `hostile-results.spec.js: resolves the close and leaves the settled thenable open` | E |
| C-HOS-2 | Foreign members are read once; captured methods run even with `call` shadowed | `hostile-results.spec.js: reads a foreign return member once`, `hostile-results.spec.js: captured methods whose own` | E |
| C-MEM-1 | No heap retained per pull or per skipped iterator, in any mode | `memory.spec.js: does not retain memory per pull`, `memory.spec.js: keeps the live promises of one pull flat` | M |
| C-MEM-2 | Delivered or closed values, items and iterators are collectable | `memory.spec.js: collectability` (`npm run test:collectability`) | M |
| C-DIFF-1 | A change to the scheduling code moves no delivery, step or foreign call (including live sub-iterator `return()` order) against a reference build; this is an implementation-stability check, not a public close-order guarantee; the pinned cases are `[change-detector]`s | `differential.spec.js: produces the same trace as the reference`, `differential.spec.js: pinned cases (no reference build needed)` | D |
| C-SCL-1 | A huge `bufferSize` neither overflows the stack nor drains quadratically | `basic.spec.js: should support very large bufferSize values`, `eager.spec.js: walks long phantom- and done-lane chains`, `memory.spec.js: drains a 3-item source behind an 8000-slot` | E M |

## Tiers and how to run them

| Tier | Command | When | Time |
|---|---|---|---|
| everything local | `npm test` | pre-push hook, CI | about 20 s of mocha, plus lint, tsc, knip |
| one file or contract | `npx mocha test/<file>.spec.js -g "<title or C-ID>"` | by hand | seconds |
| deep properties | `FC_NUM_RUNS=2000 npx mocha test/properties*.spec.js` | by hand, before a merge | seconds |
| collectability | `npm run test:collectability` | inside `npm test` | about 2 s |
| reference differential | `BAI_REFERENCE=<ref>/index.js DIFF_CASES=20000 npm run diff:ref` | by hand, for changes that must not move a tick | about 5 s per 20000 cases |
| mutants *(planned)* | `npm run mutants` | before a refactor lands | about 30 min |

Scripts named `test:*` run on every `npm test`. Never give a slow or non-deterministic check that prefix.

Internal helpers have unit specs outside the map (`misc.spec.js: arrayDeleteLastInPlace()`).

## Writing tests

- **Find the contract first** and put the test in its file. Title it with the promise, no "should", and the mode (`(mode: …, errors: …)`) whenever it loops over modes.
- **Cover every mode the contract applies to.** Use a table when the outcome differs across mode × policy; write every cell as a literal in its row, never computed from the mode (no `mode ===` branches).
- **Fake timers or microtask-only fixtures, never wall-clock.** `const flow = (async () => …)(); await clock.runAllAsync(); await flow;`. Attach `.catch(() => {})` before running the clock: rejections are strict.
- **Build foreign iterators from the zoo** (`helpers/zoo.js`: generator, queuing, non-queuing, out-of-order, shared, thenable, hostile, blocked, endless, lock-holding, one-shot, bad `return()`, no `return()`). Bugs here came from shapes, not schedules. Overlap and next-after-return checks need a non-queuing model: generators queue `next()`. For exactly-once use `collectNextOutcomes` and `expectSingleRejectionThenDone`.
- **Tag an expectation read off a run rather than derived from native or the docs `[characterization]`, and one that pins an exact tick, timeline or trace `[change-detector]`.** Re-baseline one only with a commit body saying why the move is intended.

## Adding a test for a new bug

1. Reproduce it as a plain example in the contract's file, red before the fix. **Every search finding (property, explorer, fuzzer) is pinned as a plain example**; regression protection never depends on run count or seed.
2. Add the cells for the other modes and policies the contract covers.
3. If no contract ID fits, add a row to the map above in the same commit.

A property failure prints a seed and a path: replay with `FC_SEED=<seed> FC_PATH=<path> npx mocha test/<file>.spec.js -g "<title>"`. Rule out the model first (check the counterexample against native `for await`); a "vacuous run" means an oracle branch never fired: raise `FC_NUM_RUNS`, never delete the gate.

## Intentional differences from nested `for await`

Prefetching up to `bufferSize` source items (concurrent source `next()`, early-close drops); `return()` while a prefetched `next()` is pending (unordered, ordered); concurrent closes; unordered delivery by completion; fail-eventually draining past the first error; fail-fast reporting the first failure by the clock; `eagerly-ordered` starting generator bodies at dispatch.

## Deliberately open (no test, no generator, until decided)

Adding a spec for one is a product decision, not a test fix: decide it (CLAUDE.md, DECISIONS), then pin it and move it to the map in the same commit.
- **The close call order.** All `return()`s are called concurrently; specs assert the set closed and exactly-once, never the order. Which error a close surfaces is pinned (C-CLS-7).
- **The abort window.** A parked `next()` takes an abort a microtask or two after `abort()`; a close inside that window suppresses it. Specs assert both ends (a same-tick close wins; a `next()` that took the abort rejects), never the length per mode.
- **The `next()`/`return()` race.** Whether a `next()` racing a same-tick `return()`, or an abort with two pulls pending, gets a buffered value or done. Only the very first eagerly-ordered pull is native-like today; a chained `next()` drops the value in every mode.

## Unspecified (documented current behaviour, never asserted)

- A plain-iterable source blocked in `next()` holds the close until its next item (`cleanupTimeout` bounds it; the cancel channel, C-IN-1, is the pinned way out).
- Prefetched items are dropped on an early close; a one-shot source loses them.
- A misbehaving source answering a pre-done pull with a value after done.
- Exactly how many callbacks run while an ordered head is pending; the delivery order of same-tick settlements beyond C-ORD-1.
- An iterator dropped without a close, while its long-lived signal stays alive, stays retained.
