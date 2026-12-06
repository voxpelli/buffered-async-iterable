# Upstream ledger

Engine and platform behaviour this library works around, kept here so it can be reported upstream when there is time. Each entry has a self-contained reproduction, the evidence so far and a status. Nothing here is a bug in this library.

## V8: `WeakMap` set/delete churn gets slower as more keys are live

**Status:** not reported. A workaround is proposed in #59 (see "Workaround").
**Engines affected:** V8, measured on Node 22.23.5 through 27.0.0-alpha.0.2.0 (V8 12.4 → 15.6). JavaScriptCore (Bun 1.4.5) is not affected.
**Last checked:** 2026-12-01.

### What happens

A `WeakMap` used as a churning side table (a ring of L live keys, where each step deletes the oldest key and sets a fresh one) costs more per step the more keys are live. A `Map` doing the same work stays flat. That is the "one entry per in-flight promise" pattern, which this library uses for `promisesToSourceIteratorMap`. `subStepTails` churns too, but its keys are sub-iterators, so its live keys number at most the live sub-iterators (see "Workaround" below).

Medians of the time per churn iteration, 1,000,000 iterations per rep, on a shared 4-core Linux box. The timed loop creates the fresh key and updates the ring as well as doing the delete+set pair, so the figures are an upper bound on the delete+set cost; the `Map` column runs the same loop:

| Runtime | Key type | L=1 | L=6 | L=64 | L=1024 | Map at L=1024 |
|---|---|---|---|---|---|---|
| Node 22.23.5 (V8 12.4) | fresh promises | 127 ns | 261 ns | 357 ns | 650 ns | 120 ns |
| Node 22.23.5 (V8 12.4) | fresh objects | 83 ns | 231 ns | 296 ns | 575 ns | 73 ns |
| Node 24.23.0 (V8 13.6) | fresh objects | 75 ns | 168 ns | 316 ns | 436 ns | 76 ns |
| Node 26.14.0 (V8 14.6) | fresh objects | 71 ns | 176 ns | 310 ns | 445 ns | 78 ns |
| Node 27.0.0-alpha.0.2.0 (V8 15.6) | fresh objects | 68 ns | 167 ns | 288 ns | 477 ns | 72 ns |
| Bun 1.4.5 (JSC) | fresh objects | 59 ns | 91 ns | 86 ns | 100 ns | 199 ns |

Keys that are already tenured and already have an identity hash still grow, from 181 ns at L=6 to 463 ns at L=1024 on Node 22. So identity-hash creation and the young-key write barrier are not the main cause of the growth.

A variant that pre-fills the table and then sets a fresh key before deleting the oldest did not show the growth in a quick run. That may help narrow the cause: tombstone accumulation or the amortization of rehashing is a likely suspect. This is not established.

### What the spec requires, and why this looks like implementation cost

[ECMA-262 §24.3 WeakMap Objects](https://tc39.es/ecma262/multipage/keyed-collections.html#sec-weakmap-objects) requires keys to be unobservable and access times to be sublinear on average. Its informative note leaves the implementation open: each table may store its own entries, which needs coordination with the GC, or each key object may carry an inverted mapping to the tables that hold it. Ephemeron tables processed by the GC, as V8 uses, are one way to build the first; the spec requires neither them nor any other GC-side mechanism. It forces nothing beyond ordinary hash-table cost on each set or delete.

### Where in V8 (as of the 15.6 tag; pointers, not a diagnosis)

- `src/builtins/builtins-collections-gen.cc`: inserting into the `EphemeronHashTable` falls back to the C++ runtime (`Runtime::kWeakCollectionSet`) when `ShouldRehash` or `InsufficientCapacityToAdd` holds. Deletes leave holes and call the runtime when `ShouldShrink` holds. The source still carries `// TODO(pwong): Port HashTable's Rehash() and EnsureCapacity() to CSA`.
- When a young key is written into an old table, the write goes through `EphemeronRememberedSet::RecordEphemeronKeyWrite`, which takes a mutex.

Recent V8 work does not touch this path:
- big-table hash spreading, issue [375033082](https://issues.chromium.org/issues/375033082), landed 2025-01-24;
- `WeakMap.prototype.get` inlining, 2026-05-07;
- `getOrInsert` (upsert), enabled from M145.

No issue or design document about set/delete churn on small tables was found.

### Reproduction

Save the script below as `weakmap-churn.mjs`, then run `node --expose-gc weakmap-churn.mjs`, `bun weakmap-churn.mjs` or `d8 --expose-gc weakmap-churn.mjs` (d8 loads a `.mjs` file as a module). It reports the time per churn iteration.

```js
// WeakMap set/delete churn with fresh keys: the time per churn iteration
// (create a fresh key, delete the oldest, set the fresh one, update the
// ring) as a function of how many keys are live at once (L). Map is the
// control, running the same loop.
// Pattern: a ring of L live keys; each step deletes the oldest and sets a
// fresh one (e.g. one entry per in-flight promise).
// Runs on Node, Bun and d8. Without --expose-gc (Node, d8) no GC runs
// between reps.
const gc = globalThis.gc ?? (globalThis.Bun ? () => Bun.gc(true) : () => {});
const now = globalThis.performance?.now ? () => performance.now() : () => Date.now();
const OPS = 1_000_000;
const churn = (Ctor, live, mkKey) => {
  const c = new Ctor();
  const ring = new Array(live);
  for (let i = 0; i < OPS; i++) {
    const k = mkKey(i);
    const j = i % live;
    if (ring[j]) c.delete(ring[j]);
    c.set(k, i);
    ring[j] = k;
  }
  return ring.length;
};
const nsPerOp = (fn) => {
  const t = [];
  for (let r = 0; r < 7; r++) {
    gc();
    const s = now();
    fn();
    if (r >= 2) t.push(((now() - s) * 1e6) / OPS);
  }
  return t.toSorted((a, b) => a - b)[t.length >> 1];
};
const rt = globalThis.Bun
  ? `bun ${Bun.version}`
  : globalThis.process?.versions?.v8
    ? `node ${process.version} (V8 ${process.versions.v8})`
    : typeof globalThis.version === 'function'
      ? `d8 (V8 ${globalThis.version()})`
      : 'unknown runtime';
console.log(rt);
for (const [label, mk] of [['fresh promise keys', i => Promise.resolve(i)], ['fresh object keys', i => ({ i })]]) {
  console.log(`  ${label}:`);
  for (const live of [1, 6, 64, 1024]) {
    const w = nsPerOp(() => churn(WeakMap, live, mk));
    const m = nsPerOp(() => churn(Map, live, mk));
    console.log(`    L=${String(live).padEnd(5)} WeakMap ${w.toFixed(0).padStart(4)} ns   Map ${m.toFixed(0).padStart(4)} ns   (${(w / m).toFixed(1)}x)`);
  }
}
```

### Before reporting

1. Re-run the reproduction on the newest Node and on a V8 `d8` build from main, since the report should be against current V8.
2. Pin down which path produces the growth. Count runtime calls with `--runtime-call-stats`, or profile with `--prof` and look for `Runtime_WeakCollectionSet` and rehash frames.
3. Report it to the V8 issue tracker (issues.chromium.org, component Blink>JavaScript>Runtime or similar), linking issue 375033082 as related.

### Workaround

In this library two `WeakMap`s sit on the unordered hot path, keyed differently. `promisesToSourceIteratorMap` is keyed per in-flight promise: one entry per buffer slot, added when the slot is created. `subStepTails` is keyed per sub-iterator: several slots targeting one sub-iterator all update that iterator's single entry, which holds the newest pending step, so it has at most one entry per live sub-iterator.

The optional performance work in #59 replaces the first with an array kept in step with the buffer, so no hashing happens on the hot path. With instant callbacks on Node 22 that cut unordered mode's per-item cost by about 20%.

A plain `Map` would also avoid the V8 cost. On JavaScriptCore, though, `Map` is about twice as slow as `WeakMap` (see the table above), so a design with no hashing at all is the portable choice.
