import chai from 'chai';

import {
  bufferedAsyncMap,
  mergeIterables,
} from '../index.js';

chai.should();

const BOTH_MESSAGE = 'Expected only one of mode and the deprecated ordered option, got both: delete ordered and keep mode';
const ORDERED_MESSAGE = "Expected the deprecated ordered option to be a boolean: use mode: 'unordered', 'ordered' or 'eagerly-ordered' instead";
const MODE_MESSAGE = "Expected mode to be 'unordered', 'ordered' or 'eagerly-ordered'";
const ERRORS_MESSAGE = "Expected errors to be 'fail-eventually', 'fail-fast' or 'fail-in-order'";
const FAIL_IN_ORDER_MESSAGE = "Expected errors: 'fail-in-order' to be used with mode: 'ordered' or 'eagerly-ordered' (the default mode is 'unordered', which has no source order to fail in)";

/** @type {(item: number) => Promise<number>} */
const identity = async (item) => item;

/**
 * Both entry points accept every mode. mergeIterables hands its options to
 * bufferedAsyncMap unchanged (index.js), so the validation rules run once,
 * through bufferedAsyncMap: a merge cell per rule killed exactly what its
 * bufferedAsyncMap twin killed.
 *
 * @type {Array<[string, (options: unknown) => AsyncIterableIterator<number>]>}
 */
const entryPoints = [
  ['bufferedAsyncMap', (options) => bufferedAsyncMap([1, 2], identity, /** @type {*} */ (options))],
  ['mergeIterables', (options) => mergeIterables([[1], [2]], /** @type {*} */ (options))],
];

/** @type {(options: unknown) => AsyncIterableIterator<number>} */
const construct = (options) => bufferedAsyncMap([1, 2], identity, /** @type {*} */ (options));

/**
 * @param {AsyncIterable<number>} iterable
 * @returns {Promise<number[]>}
 */
const collect = async (iterable) => {
  /** @type {number[]} */
  const values = [];
  for await (const value of iterable) values.push(value);
  return values;
};

/**
 * Drains a three-item generator workload, tracking how many generator bodies
 * overlap.
 *
 * @param {Record<string, unknown>} options
 * @returns {Promise<{ values: number[], maxInFlight: number }>}
 */
const runGeneratorWorkload = async (options) => {
  let inFlight = 0;
  let maxInFlight = 0;
  const iterator = bufferedAsyncMap([0, 1, 2], async function * (item) {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await undefined;
    yield item;
    yield item + 10;
    inFlight -= 1;
  }, /** @type {*} */ (options));
  return { values: await collect(iterator), maxInFlight };
};

/** @returns {AsyncGenerator<number>} */
async function * slowFirst () {
  await new Promise(resolve => { setTimeout(resolve, 5); });
  yield 1;
  yield 2;
}

/** @returns {AsyncGenerator<number>} */
async function * fastSecond () {
  yield 3;
  yield 4;
}

describe('options', () => {
  for (const [name, constructEntry] of entryPoints) {
    describe(name, () => {
      it('accepts every mode, the legacy boolean and no options at all', () => {
        for (const options of [undefined, {}, { mode: 'unordered' }, { mode: 'ordered' }, { mode: 'eagerly-ordered' }, { ordered: false }, { ordered: true }]) {
          (() => constructEntry(options)).should.not.throw();
        }
      });
    });
  }

  describe('bufferedAsyncMap', () => {
    it('treats an explicit undefined as omitted for every key', () => {
      (() => construct({
        bufferSize: undefined,
        cleanupTimeout: undefined,
        errors: undefined,
        lookahead: undefined,
        mode: undefined,
        ordered: undefined,
        signal: undefined,
      })).should.not.throw();
      (() => construct({ mode: undefined, ordered: true })).should.not.throw();
      (() => construct({ mode: 'ordered', ordered: undefined })).should.not.throw();
      (() => construct({ mode: undefined, errors: 'fail-in-order', ordered: true })).should.not.throw();
    });

    it('rejects mode and ordered together, even when they agree', () => {
      for (const options of [
        { mode: 'ordered', ordered: true },
        { mode: 'unordered', ordered: false },
        { mode: 'eagerly-ordered', ordered: true },
        { mode: 'eagerly-ordered', ordered: false },
        { mode: 'unordered', ordered: true },
      ]) {
        (() => construct(options)).should.throw(TypeError, BOTH_MESSAGE);
      }
    });

    it('rejects a spread that mixes the two spellings', () => {
      const defaults = { ordered: true };
      const userOptions = { mode: 'eagerly-ordered' };
      (() => construct({ ...defaults, ...userOptions })).should.throw(TypeError, BOTH_MESSAGE);
    });

    it('rejects a non-boolean ordered, including the unpublished string spelling', () => {
      // eslint-disable-next-line unicorn/no-null -- null is a defined, non-boolean value
      for (const ordered of ['eager', 'yes', 1, 0, null, {}]) {
        (() => construct({ ordered })).should.throw(TypeError, ORDERED_MESSAGE);
      }
    });

    it('rejects an unknown mode', () => {
      // eslint-disable-next-line unicorn/no-null -- null is a defined, non-mode value
      for (const mode of ['eager', 'sequential', 'Ordered', true, false, 1, null]) {
        (() => construct({ mode })).should.throw(TypeError, MODE_MESSAGE);
      }
    });

    it('rejects an unknown errors value', () => {
      // eslint-disable-next-line unicorn/no-null -- null is a defined, non-errors value
      for (const errors of ['isolate', 'fail-in-order ', 'failFast', true, null]) {
        (() => construct({ errors })).should.throw(TypeError, ERRORS_MESSAGE);
      }
    });

    it("rejects errors: 'fail-in-order' with the unordered mode, the default included", () => {
      for (const options of [
        { errors: 'fail-in-order' },
        { errors: 'fail-in-order', mode: 'unordered' },
        { errors: 'fail-in-order', ordered: false },
        { errors: 'fail-in-order', mode: undefined, ordered: undefined },
      ]) {
        (() => construct(options)).should.throw(TypeError, FAIL_IN_ORDER_MESSAGE);
      }
    });

    it("accepts errors: 'fail-in-order' with either ordered mode or the legacy ordered: true", () => {
      for (const options of [
        { errors: 'fail-in-order', mode: 'ordered' },
        { errors: 'fail-in-order', mode: 'eagerly-ordered' },
        { errors: 'fail-in-order', mode: 'eagerly-ordered', lookahead: 2 },
        { errors: 'fail-in-order', ordered: true },
      ]) {
        (() => construct(options)).should.not.throw();
      }
    });
  });

  describe('the deprecated ordered alias', () => {
    it("ordered: true behaves as mode: 'ordered' (generator callbacks run one at a time)", async () => {
      const viaAlias = await runGeneratorWorkload({ ordered: true });
      const viaMode = await runGeneratorWorkload({ mode: 'ordered' });
      viaAlias.should.deep.equal(viaMode);
      viaMode.should.deep.equal({ values: [0, 10, 1, 11, 2, 12], maxInFlight: 1 });
    });

    it("ordered: true drains mergeIterables inputs in array order, as mode: 'ordered' does", async () => {
      /** @type {Array<[unknown, number[]]>} */
      const cases = [
        [{ ordered: true }, [1, 2, 3, 4]],
        [{ mode: 'ordered' }, [1, 2, 3, 4]],
        [{ mode: 'eagerly-ordered' }, [1, 2, 3, 4]],
        // Unordered (the default, and ordered: false) interleaves: the fast input wins.
        [{ ordered: false }, [3, 4, 1, 2]],
        [undefined, [3, 4, 1, 2]],
      ];
      for (const [options, expected] of cases) {
        const values = await collect(mergeIterables([slowFirst(), fastSecond()], /** @type {*} */ (options)));
        values.should.deep.equal(expected, JSON.stringify(options));
      }
    });
  });
});
