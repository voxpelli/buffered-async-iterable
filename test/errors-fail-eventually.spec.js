import chai from 'chai';
import sinon from 'sinon';

import {
  bufferedAsyncMap,
} from '../index.js';
import {
  collectNextOutcomes,
  lockHoldingCallbacks,
} from './utils.js';

chai.should();

// Pins of the default error mode's close timing: a callback-returned
// iterator that a fail-eventually capture leaves unstepped is closed as soon
// as no step is in flight on it, not at the end of the drain.

/**
 * @param {Array<{ rejected: boolean, value: unknown }>} outcomes
 * @returns {string[]}
 */
const summarize = (outcomes) => outcomes.map(o => {
  if (o.rejected) return `reject ${/** @type {Error} */ (o.value).message}`;
  const result = /** @type {IteratorResult<unknown>} */ (o.value);
  return result.done ? 'done' : `value ${String(result.value)}`;
});

describe('bufferedAsyncMap() errors: fail-eventually close timing', () => {
  /** @type {import('sinon').SinonFakeTimers} */
  let clock;

  beforeEach(() => {
    clock = sinon.useFakeTimers();
  });

  afterEach(() => {
    clock.restore();
    sinon.restore();
  });

  describe('a generator abandoned at the capture', () => {
    // Item 2 takes the lock at t=1 and yields at t=21; item 1 waits for it from
    // t=5; item 0 rejects at t=3. No generator is stepped after the capture,
    // so item 2's would keep the lock until cleanup, and cleanup waits for the
    // drain, which waits for item 1's step: a deadlock. Closing item 2's
    // generator once its step settles releases the lock.
    const cases = /** @type {const} */ ([
      { ordered: false, lookahead: undefined, values: ['2.a', '1.a'] },
      { ordered: 'eager', lookahead: 1, values: ['1.a', '2.a'] },
      { ordered: 'eager', lookahead: 3, values: ['1.a', '2.a'] },
    ]);

    for (const { lookahead, ordered, values } of cases) {
      it(`rejects, runs every finally and returns each generator once (ordered: ${ordered}${lookahead ? `, lookahead: ${lookahead}` : ''})`, async () => {
        const boom = new Error('boom');
        const { callback, finalized, returns } = lockHoldingCallbacks({ delays: [3, 5, 1], error: boom, failItem: 0 });
        const iterator = ordered === 'eager'
          ? bufferedAsyncMap([0, 1, 2], callback, { ordered, lookahead })
          : bufferedAsyncMap([0, 1, 2], callback, { ordered });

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

    it('leaves the source handed back by a callback to cleanup, which returns it once (ordered: eager)', async () => {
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
      ), { ordered: 'eager', bufferSize: 2 });

      const flow = collectNextOutcomes(iterator, 3);
      await clock.runAllAsync();

      summarize(await flow).should.deep.equal(['value 2', 'reject boom', 'done']);
      finalized.should.equal(true);
      returns.should.equal(1);
    });
  });
});
