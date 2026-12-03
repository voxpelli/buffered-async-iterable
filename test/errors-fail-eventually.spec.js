import chai from 'chai';
import sinon from 'sinon';

import {
  bufferedAsyncMap,
} from '../index.js';
import {
  collectNextOutcomes,
  lockHoldingCallbacks,
  promisableTimeout,
} from './utils.js';

chai.should();

// Pins of the default error mode, timeline and all, in every dispatch mode:
// which callbacks start and when, when each per-callback signal aborts, which
// values are delivered after the first error, and what the drain throws. The
// producer-side error modes share every pull and dispatch site with this one,
// so these are the guard that the default stays exactly as it was.

const errA = new Error('A');
const errB = new Error('B');
// Item 1 fails before item 0 settles; item 4 fails later; the rest succeed.
const delays = [40, 5, 10, 25, 5, 5, 5, 5];

/**
 * @param {Array<{ rejected: boolean, value: unknown }>} outcomes
 * @returns {string[]}
 */
const summarize = (outcomes) => outcomes.map(o => {
  if (o.rejected) {
    return o.value instanceof AggregateError
      ? `reject Aggregate(${o.value.errors.map(e => /** @type {Error} */ (e).message).join(',')})`
      : `reject ${/** @type {Error} */ (o.value).message}`;
  }
  const result = /** @type {IteratorResult<unknown>} */ (o.value);
  return result.done ? 'done' : `value ${String(result.value)}`;
});

/**
 * @param {string[]} log
 * @param {'plain' | 'generator'} kind
 * @returns {(item: number, opts: { signal: AbortSignal }) => Promise<number> | AsyncGenerator<number>}
 */
const makeCallback = (log, kind) => kind === 'plain'
  ? async (item, { signal }) => {
    log.push(`start ${item} @${Date.now()}`);
    signal.addEventListener('abort', () => { log.push(`abort ${item} @${Date.now()}`); });
    await promisableTimeout(/** @type {number} */ (delays[item]));
    if (item === 1) throw errA;
    if (item === 4) throw errB;
    return item;
  }
  : async function * (item, { signal }) {
    log.push(`start ${item} @${Date.now()}`);
    signal.addEventListener('abort', () => { log.push(`abort ${item} @${Date.now()}`); });
    await promisableTimeout(/** @type {number} */ (delays[item]));
    yield item;
    await promisableTimeout(/** @type {number} */ (delays[item]));
    if (item === 1) throw errA;
    if (item === 4) throw errB;
    yield item + 100;
  };

/**
 * @param {number} count
 * @returns {string[]}
 */
const dones = (count) => Array.from({ length: count }, () => 'done');

/** @type {Record<string, { log: string[], outcomes: string[] }>} */
const expected = {
  'unordered plain': {
    log: ['start 0 @0', 'start 1 @0', 'start 2 @0', 'start 3 @0', 'start 4 @0', 'abort 0 @40', 'abort 1 @40', 'abort 2 @40', 'abort 3 @40', 'abort 4 @40'],
    outcomes: ['value 2', 'value 3', 'value 0', 'reject Aggregate(A,B)', ...dones(16)],
  },
  'unordered generator': {
    log: ['start 0 @0', 'start 1 @0', 'start 2 @0', 'start 3 @0', 'start 4 @0', 'abort 0 @40', 'abort 1 @40', 'abort 2 @40', 'abort 3 @40', 'abort 4 @40'],
    outcomes: ['value 1', 'value 4', 'value 2', 'value 102', 'value 3', 'value 0', 'reject Aggregate(A,B)', ...dones(13)],
  },
  'ordered plain': {
    log: ['start 0 @0', 'start 1 @0', 'start 2 @0', 'start 3 @0', 'start 4 @0', 'start 5 @40', 'abort 0 @45', 'abort 1 @45', 'abort 2 @45', 'abort 3 @45', 'abort 4 @45', 'abort 5 @45'],
    outcomes: ['value 0', 'value 2', 'value 3', 'value 5', 'reject Aggregate(A,B)', ...dones(15)],
  },
  'ordered generator': {
    log: ['start 0 @0', 'start 1 @80', 'abort 0 @90', 'abort 1 @90'],
    outcomes: ['value 0', 'value 100', 'value 1', 'reject A', ...dones(16)],
  },
  'eagerly-ordered plain': {
    log: ['start 0 @0', 'start 1 @0', 'start 2 @0', 'start 3 @0', 'start 4 @0', 'start 5 @40', 'abort 0 @45', 'abort 1 @45', 'abort 2 @45', 'abort 3 @45', 'abort 4 @45', 'abort 5 @45'],
    outcomes: ['value 0', 'value 2', 'value 3', 'value 5', 'reject Aggregate(A,B)', ...dones(15)],
  },
  'eagerly-ordered generator': {
    log: ['start 0 @0', 'start 1 @0', 'start 2 @0', 'start 3 @0', 'start 4 @0', 'start 5 @80', 'abort 0 @85', 'abort 1 @85', 'abort 2 @85', 'abort 3 @85', 'abort 4 @85', 'abort 5 @85'],
    outcomes: ['value 0', 'value 100', 'value 1', 'value 2', 'value 3', 'value 4', 'value 5', 'reject A', ...dones(12)],
  },
};

/** @type {Record<string, { log: string[], outcomes: string[] }>} */
const expectedSourceError = {
  'unordered': {
    log: ['start 0 @0', 'start 1 @0', 'start 2 @0'],
    outcomes: ['value 2', 'value 1', 'value 0', 'reject source', 'done', 'done'],
  },
  'ordered': {
    log: ['start 0 @0', 'start 1 @0', 'start 2 @0'],
    outcomes: ['value 0', 'value 1', 'value 2', 'reject source', 'done', 'done'],
  },
  'eagerly-ordered': {
    log: ['start 0 @0', 'start 1 @0', 'start 2 @0'],
    outcomes: ['value 0', 'value 1', 'value 2', 'reject source', 'done', 'done'],
  },
};

describe('bufferedAsyncMap() errors: fail-eventually pins', () => {
  /** @type {import('sinon').SinonFakeTimers} */
  let clock;

  beforeEach(() => {
    clock = sinon.useFakeTimers();
  });

  afterEach(() => {
    sinon.restore();
  });

  for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
    for (const kind of /** @type {const} */ (['plain', 'generator'])) {
      it(`drains and throws exactly as pinned (mode: ${mode}, ${kind} callback)`, async () => {
        /** @type {string[]} */
        const log = [];
        const iterator = bufferedAsyncMap([0, 1, 2, 3, 4, 5, 6, 7], makeCallback(log, kind), { mode, bufferSize: 5 });

        const flow = collectNextOutcomes(iterator, 20);
        await clock.runAllAsync();
        const outcomes = summarize(await flow);

        const key = `${mode} ${kind}`;
        chai.expect({ log, outcomes }).to.deep.equal(expected[key]);
      });
    }

    it(`drains in-flight callbacks after a source error (mode: ${mode})`, async () => {
      const sourceErr = new Error('source');
      /** @returns {AsyncGenerator<number>} */
      async function * source () {
        yield 0;
        yield 1;
        yield 2;
        throw sourceErr;
      }
      /** @type {string[]} */
      const log = [];
      const iterator = bufferedAsyncMap(source(), async (item) => {
        log.push(`start ${item} @${Date.now()}`);
        await promisableTimeout(30 - (item * 10));
        return item;
      }, { mode, bufferSize: 5 });

      const flow = collectNextOutcomes(iterator, 6);
      await clock.runAllAsync();
      const outcomes = summarize(await flow);

      chai.expect({ log, outcomes }).to.deep.equal(expectedSourceError[mode]);
    });

    it(`aborts no signal and starts no callback on an error nobody has pulled (mode: ${mode})`, async () => {
      /** @type {string[]} */
      const log = [];
      const iterator = bufferedAsyncMap([0, 1, 2, 3, 4, 5, 6, 7], makeCallback(log, 'plain'), { mode, bufferSize: 3 });

      // Item 1 has failed at t=5; item 0 is still running at t=30.
      await clock.tickAsync(30);
      log.should.deep.equal(['start 0 @0', 'start 1 @0', 'start 2 @0']);

      await iterator.return();
    });
  }

  it('closes every generator an ordered capture drain joined, once', async () => {
    // Item 2's rejection is captured, so the ordered drain stops pulling but
    // still takes the fan-outs already buffered behind it: items 3-6 join the
    // rotation, four deep, without ever being stepped. The drain's own cleanup then closes
    // the source and that rotation, each once (in an unspecified order).
    /** @type {string[]} */
    const events = [];

    /**
     * @param {string} name
     * @param {number} values
     * @returns {AsyncIterableIterator<string>}
     */
    const makeIterator = (name, values) => {
      let step = 0;
      return {
        [Symbol.asyncIterator] () { return this; },
        next: async () => {
          events.push(`${name}.next`);
          return step < values ? { done: false, value: `${name}:${step++}` } : { done: true, value: undefined };
        },
        'return': async () => {
          events.push(`${name}.return`);
          return { done: true, value: undefined };
        },
      };
    };

    const iterator = bufferedAsyncMap(makeIterator('source', 100), (item) => (
      item === 'source:2' ? Promise.reject(new Error('item-fail')) : makeIterator(`sub${item.slice('source:'.length)}`, 1)
    ), { bufferSize: 5, mode: 'ordered' });

    const outcomes = summarize(await collectNextOutcomes(iterator, 4));

    outcomes.should.deep.equal(['value sub0:0', 'value sub1:0', 'reject item-fail', 'done']);
    events.filter(event => event.endsWith('.next')).should.deep.equal([
      'source.next', 'source.next', 'source.next', 'source.next', 'source.next',
      'sub0.next', 'sub0.next', 'source.next',
      'sub1.next', 'sub1.next', 'source.next',
    ]);
    // Every step happened before the first close.
    events.slice(11).should.have.members(['source.return', 'sub6.return', 'sub5.return', 'sub4.return', 'sub3.return']);
  });

  describe('a generator abandoned at the capture', () => {
    // Item 2 takes the lock at t=1 and yields at t=21; item 1 waits for it from
    // t=5; item 0 rejects at t=3. No generator is stepped after the capture,
    // so item 2's would keep the lock until cleanup, and cleanup waits for the
    // drain, which waits for item 1's step: a deadlock. Closing item 2's
    // generator once its step settles releases the lock.
    const cases = /** @type {const} */ ([
      { mode: 'unordered', lookahead: undefined, values: ['2.a', '1.a'] },
      { mode: 'eagerly-ordered', lookahead: 1, values: ['1.a', '2.a'] },
      { mode: 'eagerly-ordered', lookahead: 3, values: ['1.a', '2.a'] },
    ]);

    for (const { lookahead, mode, values } of cases) {
      it(`rejects, runs every finally and returns each generator once (mode: ${mode}${lookahead ? `, lookahead: ${lookahead}` : ''})`, async () => {
        const boom = new Error('boom');
        const { callback, finalized, returns } = lockHoldingCallbacks({ delays: [3, 5, 1], error: boom, failItem: 0 });
        const iterator = mode === 'unordered'
          ? bufferedAsyncMap([0, 1, 2], callback, { mode })
          : bufferedAsyncMap([0, 1, 2], callback, { mode, lookahead });

        let settled = false;
        const flow = (async () => {
          const outcomes = await collectNextOutcomes(iterator, 5);
          settled = true;
          return outcomes;
        })();
        await clock.runAllAsync();

        settled.should.equal(true, 'a next() is still pending');
        summarize(await flow).should.deep.equal([...values.map(value => `value ${value}`), 'reject boom', 'done', 'done']);
        finalized.toSorted().should.deep.equal(['finally 1', 'finally 2']);
        returns.should.deep.equal({ '1': 1, '2': 1 });
      });
    }

    it('leaves the source handed back by a callback to cleanup, which returns it once (mode: eagerly-ordered)', async () => {
      // The source's own pulls are not tracked per holder, so the early
      // close skips it: the lane stepping it is forfeited at the head, and
      // cleanup returns it.
      const boom = new Error('boom');
      let returns = 0;
      let finalized = false;
      const generator = (async function * () {
        try {
          yield 0;
          yield 1;
          yield 2;
          yield 3;
        } finally {
          finalized = true;
        }
      })();
      /** @type {AsyncIterableIterator<number>} */
      const source = {
        next: () => generator.next(),
        'return': () => {
          returns += 1;
          return generator.return();
        },
        [Symbol.asyncIterator]: () => source,
      };

      // Not async: only a directly returned iterable fans out.
      const iterator = bufferedAsyncMap(source, (/** @type {number} */ item) => (
        item === 0 ? Promise.reject(boom) : source
      ), { mode: 'eagerly-ordered', bufferSize: 2 });

      const flow = collectNextOutcomes(iterator, 3);
      await clock.runAllAsync();

      summarize(await flow).should.deep.equal(['value 2', 'reject boom', 'done']);
      finalized.should.equal(true);
      returns.should.equal(1);
    });
  });
});
