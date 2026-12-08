# Changelog

## [2.0.0](https://github.com/voxpelli/buffered-async-iterable/compare/v1.0.1...v2.0.0) (2026-12-08)


### ⚠ BREAKING CHANGES

* `break`, `return()` and `await using` can now reject when a source's or callback iterator's `return()` fails, and a `return()` that resolves to a non-object is a `TypeError`
* in the default mode no callback-returned iterator is stepped once an error is captured, so values a generator would have yielded afterwards are no longer delivered; it is closed as soon as no step is in flight
* v1 ignored `ordered` on `mergeIterables`; an ordered merge now drains each input before the next, so an endless first input starves the rest
* a JavaScript callback with an optional or defaulted second parameter now receives `{ signal }` there; pass a wrapper that forwards only the item
* in the default mode, two or more errors arrive as an `AggregateError`; a single error is still thrown as is
* invalid options throw a `TypeError` instead of being coerced (`bufferSize: 0` or `2.5`, a non-boolean `ordered`, `null` for any option), and `mergeIterables` requires an array (v1 accepted any iterable of inputs, such as a `Set` or a generator) and rejects a string element instead of merging it character by character
* requires Node.js `^22.22.2 || ^24.15.0 || >=26.0.0` (v1: `>=18.6.0`) and, for the bundled types, TypeScript `>=5.9`

### 🌟 Features

* `cleanupTimeout` caps how long a close waits for a wedged source ([64e05f3](https://github.com/voxpelli/buffered-async-iterable/commit/64e05f35e53ec78ea37c18b32df6156076768d17))
* `errors: 'fail-fast'` stops at the first error: sibling callbacks are aborted and no new work starts ([b815cff](https://github.com/voxpelli/buffered-async-iterable/commit/b815cff440ac6c536cbf4fc7e132366a5e051a7c))
* `errors: 'fail-in-order'` (ordered modes) delivers the successful prefix, then the earliest failing item's error ([b815cff](https://github.com/voxpelli/buffered-async-iterable/commit/b815cff440ac6c536cbf4fc7e132366a5e051a7c))
* `errors` selects the error mode; `'fail-eventually'` stays the default ([64e05f3](https://github.com/voxpelli/buffered-async-iterable/commit/64e05f35e53ec78ea37c18b32df6156076768d17))
* `mode: 'unordered' | 'ordered' | 'eagerly-ordered'` selects dispatch, with `lookahead` for the eagerly ordered mode; the boolean `ordered` stays as a deprecated alias ([b815cff](https://github.com/voxpelli/buffered-async-iterable/commit/b815cff440ac6c536cbf4fc7e132366a5e051a7c))
* `options.signal` cancels consumption: the next `next()` rejects once with `signal.reason`, then the iterator is done ([64e05f3](https://github.com/voxpelli/buffered-async-iterable/commit/64e05f35e53ec78ea37c18b32df6156076768d17))
* every callback receives `(item, { signal })`, a signal that aborts when the iterator closes ([64e05f3](https://github.com/voxpelli/buffered-async-iterable/commit/64e05f35e53ec78ea37c18b32df6156076768d17))
* the input, or a `mergeIterables` element, may be a function `(signal) => iterable`, so a live source can end a blocked `next()` when the iterator closes ([b815cff](https://github.com/voxpelli/buffered-async-iterable/commit/b815cff440ac6c536cbf4fc7e132366a5e051a7c))
* the returned iterator implements `Symbol.asyncDispose`, for `await using` ([64e05f3](https://github.com/voxpelli/buffered-async-iterable/commit/64e05f35e53ec78ea37c18b32df6156076768d17))


### 🩹 Fixes

* `mergeIterables(input, { ordered: true })` drains its inputs in order ([b815cff](https://github.com/voxpelli/buffered-async-iterable/commit/b815cff440ac6c536cbf4fc7e132366a5e051a7c))
* `return(value)` resolves `{ done: true, value }` and awaits a thenable `value`, as `AsyncGenerator` does ([d93016c](https://github.com/voxpelli/buffered-async-iterable/commit/d93016c5c39c7aa2311b833d354bd508e3f081ff))
* a callback-returned iterator is stepped one `next()` at a time in every mode, as `for await` does ([b815cff](https://github.com/voxpelli/buffered-async-iterable/commit/b815cff440ac6c536cbf4fc7e132366a5e051a7c))
* a close waits until every iterator is released, including one acquired during the close, and concurrent closes share one cleanup ([d93016c](https://github.com/voxpelli/buffered-async-iterable/commit/d93016c5c39c7aa2311b833d354bd508e3f081ff))
* a non-`Error` rejection keeps its original value on the wrapping error's `cause` ([64e05f3](https://github.com/voxpelli/buffered-async-iterable/commit/64e05f35e53ec78ea37c18b32df6156076768d17))
* a plain close rejects with a failing `return()`'s error, as `for await` does ([b815cff](https://github.com/voxpelli/buffered-async-iterable/commit/b815cff440ac6c536cbf4fc7e132366a5e051a7c))
* build type declarations on install so git-dep consumers get types ([#54](https://github.com/voxpelli/buffered-async-iterable/issues/54)) ([faffc63](https://github.com/voxpelli/buffered-async-iterable/commit/faffc634ccd7fefa8536138f4c6c86c4d9361bf1))
* every iterator is closed exactly once, including one a callback hands over after the close ([d93016c](https://github.com/voxpelli/buffered-async-iterable/commit/d93016c5c39c7aa2311b833d354bd508e3f081ff))
* hostile iterator results (Proxies, throwing getters, spoofed tags) can no longer break the buffer pipeline ([64e05f3](https://github.com/voxpelli/buffered-async-iterable/commit/64e05f35e53ec78ea37c18b32df6156076768d17))
* inputs, callback results and iterator results are handled as `for await` handles them (see the conformance list in UPGRADING.md) ([d93016c](https://github.com/voxpelli/buffered-async-iterable/commit/d93016c5c39c7aa2311b833d354bd508e3f081ff))
* options and inputs are validated when the function is called ([64e05f3](https://github.com/voxpelli/buffered-async-iterable/commit/64e05f35e53ec78ea37c18b32df6156076768d17))
* the source is never pulled again once it has reported done ([64e05f3](https://github.com/voxpelli/buffered-async-iterable/commit/64e05f35e53ec78ea37c18b32df6156076768d17))
* the unordered mode no longer races the whole buffer on every pull, so a large buffer costs less per value and retains no memory per pull ([d93016c](https://github.com/voxpelli/buffered-async-iterable/commit/d93016c5c39c7aa2311b833d354bd508e3f081ff))


### 📚 Documentation

* fix readme example ([8ec2828](https://github.com/voxpelli/buffered-async-iterable/commit/8ec282815064f1df90c88b6468c9529ecf7e2eea))
* README restructure and an ADVANCED.md contract reference ([64e05f3](https://github.com/voxpelli/buffered-async-iterable/commit/64e05f35e53ec78ea37c18b32df6156076768d17))
* UPGRADING.md lists every behaviour change from v1, with migration notes ([b815cff](https://github.com/voxpelli/buffered-async-iterable/commit/b815cff440ac6c536cbf4fc7e132366a5e051a7c))


### 🧹 Chores

* add fast-check property suite ([#51](https://github.com/voxpelli/buffered-async-iterable/issues/51)) ([25901d7](https://github.com/voxpelli/buffered-async-iterable/commit/25901d756234878fbbaa0a30aa9cf95d9132c74c))
* **deps:** update dependency @voxpelli/eslint-config to v22 ([#44](https://github.com/voxpelli/buffered-async-iterable/issues/44)) ([7e233bb](https://github.com/voxpelli/buffered-async-iterable/commit/7e233bb9b3f28bb8e2e7a5c6945494c8f8b7afad))
* **deps:** update dev dependencies ([92bd0b5](https://github.com/voxpelli/buffered-async-iterable/commit/92bd0b58df1d5bed9699943c6cebb91fb8d8ad8d))
* **deps:** update linting ([bb7edf5](https://github.com/voxpelli/buffered-async-iterable/commit/bb7edf53de6b395ea8e83a191fd49d6b2ab18e08))
* **deps:** update linting ([50954f0](https://github.com/voxpelli/buffered-async-iterable/commit/50954f0cab9ee170f7ab27cd6b976cd95bde4eae))
* **deps:** update linting dependencies ([#32](https://github.com/voxpelli/buffered-async-iterable/issues/32)) ([1477788](https://github.com/voxpelli/buffered-async-iterable/commit/1477788973735a9b17f59a9b3c3aa3da3f79b781))
* **deps:** update linting dependencies ([#43](https://github.com/voxpelli/buffered-async-iterable/issues/43)) ([cadaa33](https://github.com/voxpelli/buffered-async-iterable/commit/cadaa3398df0c99038a3184945043cc3f21d45e6))
* **deps:** update test dependencies ([#31](https://github.com/voxpelli/buffered-async-iterable/issues/31)) ([a15f63a](https://github.com/voxpelli/buffered-async-iterable/commit/a15f63a63e3b0b78716f64925754a5b58f840c0a))
* **deps:** update test dependencies ([#40](https://github.com/voxpelli/buffered-async-iterable/issues/40)) ([8c96898](https://github.com/voxpelli/buffered-async-iterable/commit/8c9689887d1ffb7fde2b3bcfff5563c590604356))
* **deps:** update type dependencies ([#35](https://github.com/voxpelli/buffered-async-iterable/issues/35)) ([3a4c1a0](https://github.com/voxpelli/buffered-async-iterable/commit/3a4c1a05aab71f3a5f77ec4b64ecdff8332087dc))
* **deps:** update type dependencies ([#41](https://github.com/voxpelli/buffered-async-iterable/issues/41)) ([56f68bd](https://github.com/voxpelli/buffered-async-iterable/commit/56f68bdb7f9f5cf775f2520107ac90fb88a41404))
* groundwork for the eagerly ordered mode (released as `mode: 'eagerly-ordered'`) ([b992134](https://github.com/voxpelli/buffered-async-iterable/commit/b992134f6254c2ad42cd97c0f4df198dcb084041))
* require Node.js `^22.22.2 || ^24.15.0 || >=26.0.0` ([64e05f3](https://github.com/voxpelli/buffered-async-iterable/commit/64e05f35e53ec78ea37c18b32df6156076768d17))
* updated linting ([9ec9256](https://github.com/voxpelli/buffered-async-iterable/commit/9ec9256d118e5f183a6fb95565e6716a85f0c699))

## [1.0.1](https://github.com/voxpelli/buffered-async-iterable/compare/v1.0.0...v1.0.1) (2024-06-24)


### 🧹 Chores

* **deps:** update dev deps ([1bf86a4](https://github.com/voxpelli/buffered-async-iterable/commit/1bf86a48a7653603734a0a0abc02a9b80e0dc466))
* **deps:** update to neostandard based linting ([b4f8b57](https://github.com/voxpelli/buffered-async-iterable/commit/b4f8b5771a81339ad715a23630733695de520920))
* **deps:** update type dependencies ([1fdcda2](https://github.com/voxpelli/buffered-async-iterable/commit/1fdcda2bd7a1aba24fea2cfc410756f64131883a))
