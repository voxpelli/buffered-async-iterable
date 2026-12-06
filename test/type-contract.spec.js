import chai from 'chai';

import {
  bufferedAsyncMap,
  mergeIterables,
} from '../index.js';

chai.should();

/**
 * Returns a structurally typed thenable, not a Promise.
 *
 * @type {(n: number) => PromiseLike<number>}
 */
const thenableCallback = (n) => ({
  // eslint-disable-next-line unicorn/no-thenable, promise/prefer-await-to-then -- a bare thenable is the shape under test
  then: (onFulfilled) => Promise.resolve(n * 2).then(onFulfilled),
});

/**
 * @template V
 * @param {AsyncIterable<V>} iterable
 * @returns {Promise<V[]>}
 */
const drainSorted = async (iterable) => {
  const values = [];
  for await (const value of iterable) values.push(value);
  return values.toSorted();
};

describe('type-level contracts', () => {
  // The BufferedAsyncIterableIterator typedef deliberately does NOT extend
  // AsyncIterableIterator (an intersection would leak the lib's any-typed
  // method signatures); its structural assignability was previously a
  // comment-only claim. The @type-annotated assignments below turn it into
  // a compile-time gate: if a TypeScript lib upgrade ever tightens the
  // iterator types in a way that breaks the assignability, `npm run check`
  // fails here instead of downstream consumers finding out.
  it('returned iterators are assignable to AsyncIterableIterator', async () => {
    /** @type {AsyncIterableIterator<number>} */
    const mapped = bufferedAsyncMap([1, 2], async (n) => n);

    /** @type {AsyncIterableIterator<number>} */
    const merged = mergeIterables([[1, 2]]);

    // Runtime sanity on the same contract: the members the typedef promises
    // are actually there. (Optional-chained reads — through the
    // AsyncIterableIterator view, return/throw are optional members.)
    mapped.next.should.be.a('function');
    chai.expect(mapped.return).to.be.a('function');
    chai.expect(mapped.throw).to.be.a('function');
    // @ts-ignore — Symbol.asyncDispose is not part of AsyncIterableIterator
    chai.expect(mapped[Symbol.asyncDispose]).to.be.a('function');

    await mapped.return?.();
    await merged.return?.();
  });

  // Compile-time gates for what the runtime already accepts: `npm run check`
  // fails here if the declared input / callback types narrow again.
  it('mergeIterables accepts readonly arrays and const tuples', async () => {
    /** @type {ReadonlyArray<ReadonlyArray<number>>} */
    const readonlyInput = [[1, 2], [3]];
    const tuple = /** @type {const} */ ([[1, 2], [3]]);

    /** @type {AsyncIterableIterator<number>} */
    const fromReadonly = mergeIterables(readonlyInput);
    /** @type {AsyncIterableIterator<1 | 2 | 3>} */
    const fromTuple = mergeIterables(tuple);

    const seen = [];
    for await (const value of fromReadonly) seen.push(value);
    for await (const value of fromTuple) seen.push(value);
    seen.toSorted().should.deep.equal([1, 1, 2, 2, 3, 3]);
  });

  it('callbacks may return a plain value, a promise or an async iterable', async () => {
    /** @type {AsyncIterableIterator<number>} */
    const fromPlain = bufferedAsyncMap([1, 2], (n) => n * 2);
    /** @type {AsyncIterableIterator<number>} */
    const fromAsync = bufferedAsyncMap([1, 2], async (n) => n * 2);
    /** @type {AsyncIterableIterator<string>} */
    const fromGenerator = bufferedAsyncMap([1, 2], async function * (n) { yield String(n); });

    // A structurally typed thenable is awaited at runtime, so it must
    // unwrap in the types too — not be yielded as PromiseLike<number>.
    /** @type {AsyncIterableIterator<number>} */
    const fromThenable = bufferedAsyncMap([1, 2], thenableCallback);
    /** @type {typeof bufferedAsyncMap<number, Promise<number>>} */
    const mapWithExplicitResult = bufferedAsyncMap;
    // Explicit result generics name the callback's raw result. The public
    // yield type is still the fulfillment value, matching runtime await.
    /** @type {AsyncIterableIterator<number>} */
    const fromExplicitThenable = mapWithExplicitResult([1, 2], (n) => Promise.resolve(n * 2));

    // Per iterator and without coercion, so a number yielded as '4' fails.
    const [thenableValues, explicitValues, syncValues, asyncValues, generatorValues] = await Promise.all([
      drainSorted(fromThenable),
      drainSorted(fromExplicitThenable),
      drainSorted(fromPlain),
      drainSorted(fromAsync),
      drainSorted(fromGenerator),
    ]);
    thenableValues.should.deep.equal([2, 4]);
    // Keep the explicit generic path runtime-pinned too; the compile-time
    // assignment above is the finding 12 regression gate.
    explicitValues.should.deep.equal([2, 4]);
    syncValues.should.deep.equal([2, 4]);
    asyncValues.should.deep.equal([2, 4]);
    generatorValues.should.deep.equal(['1', '2']);
  });
});
