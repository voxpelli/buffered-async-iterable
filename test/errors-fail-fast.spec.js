import chai from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import {
  bufferedAsyncMap,
} from '../index.js';
import {
  collectNextOutcomes,
  expectSingleRejectionThenDone,
  fromArray,
  promisableTimeout,
  sourceThatThrows,
  stubAsyncIterator,
  yieldValuesOverTime,
} from './utils.js';

chai.use(chaiAsPromised);
chai.use(sinonChai);
const should = chai.should();

const MODES = /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered']);

/**
 * Observes a promise without awaiting it, so a spec can assert "still
 * pending" without hanging on a promise that never settles.
 *
 * @param {Promise<unknown>} promise
 * @returns {{ settled: boolean, rejected: boolean, value: unknown }}
 */
const track = (promise) => {
  const state = { settled: false, rejected: false, value: /** @type {unknown} */ (undefined) };
  (async () => {
    try {
      state.value = await promise;
    } catch (err) {
      state.rejected = true;
      state.value = err;
    }
    state.settled = true;
  })();
  return state;
};

/**
 * A sleep that ends early, by rejecting with the signal's reason, when the
 * signal aborts: a callback that honours its per-callback signal.
 *
 * @param {number} ms
 * @param {AbortSignal} signal
 * @returns {Promise<void>}
 */
const abortableSleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => {
    clearTimeout(timer);
    reject(signal.reason);
  }, { once: true });
});

describe('bufferedAsyncMap() errors: fail-fast', () => {
  /** @type {import('sinon').SinonFakeTimers} */
  let clock;

  beforeEach(() => {
    clock = sinon.useFakeTimers();
  });

  afterEach(() => {
    sinon.restore();
  });

  // --- Validation & default ---

  it("throws TypeError when errors is not 'fail-eventually'/'fail-fast'/'fail-in-order'", () => {
    should.Throw(() => {
      bufferedAsyncMap(
        fromArray([0, 1]),
        async (item) => item,
        // @ts-expect-error
        { errors: 'isolate' }
      );
    }, TypeError, "Expected errors to be 'fail-eventually', 'fail-fast' or 'fail-in-order'");
  });

  // --- fail-fast semantics ---

  it('first callback error rejects next .next() with that error; subsequent calls return done', async () => {
    const reason = new Error('cb-error');
    const callback = sinon.stub()
      .returnsArg(0)
      .onCall(1).rejects(reason);

    const iterator = bufferedAsyncMap(
      yieldValuesOverTime(20, 100),
      callback,
      { errors: 'fail-fast', bufferSize: 2 }
    );

    const flow = collectNextOutcomes(iterator, 5);
    await clock.runAllAsync();

    expectSingleRejectionThenDone(await flow, reason);
  });

  it('a synchronously-throwing callback short-circuits with the original error and closes the source', async () => {
    const thrown = new Error('sync-fail-fast');
    const returnSpy = sinon.spy();

    /** @returns {AsyncIterable<number>} */
    async function * source () {
      try {
        yield 0;
        yield 1;
        yield 2;
        yield 3;
      } finally {
        returnSpy();
      }
    }

    // Plain (non-async) callback that throws synchronously — pre-fix this
    // rejected the raw buffer slot: every next() rejected forever and the
    // source's finally never ran.
    const iterator = bufferedAsyncMap(source(), (item) => {
      if (item === 1) throw thrown;
      return Promise.resolve(item);
    }, { errors: 'fail-fast', bufferSize: 2 });

    const flow = collectNextOutcomes(iterator, 5);
    await clock.runAllAsync();

    expectSingleRejectionThenDone(await flow, thrown);
    returnSpy.should.have.been.calledOnce;
  });

  it('a sub-iterator whose next() throws synchronously rejects once then closes', async () => {
    const thrown = new Error('sync-next-boom');

    let calls = 0;
    /** @type {(item: string) => AsyncIterable<string>} */
    const callback = () => ({
      [Symbol.asyncIterator]: () => ({
        next: () => {
          calls += 1;
          if (calls === 2) throw thrown;
          return Promise.resolve(/** @type {IteratorResult<string>} */ ({ done: false, value: `sub-${calls}` }));
        },
      }),
    });

    const iterator = bufferedAsyncMap(['a'], callback, { errors: 'fail-fast', bufferSize: 2 });

    const flow = collectNextOutcomes(iterator, 5);
    await clock.runAllAsync();

    // Exactly one rejection with the original error, then done forever — the
    // pre-fix repro leaked further sub-iterator values AFTER the rejection.
    expectSingleRejectionThenDone(await flow, thrown);
  });

  it('drops a fail-fast error that lost the shutdown race to a synchronous abort (abort wins, once)', async () => {
    // The only reachable route to "fail-fast error with abortReason already
    // set": synchronous user re-entry — a callback result whose
    // [Symbol.asyncIterator]() body aborts the external signal and then
    // throws, between nextValue's post-race abort re-check and
    // handleStreamError. Exactly one rejection (the abort reason); the
    // re-entry error is deliberately dropped, mirroring Promise.all.
    const reason = new Error('sync-re-entry abort');
    const ac = new AbortController();

    /** @type {(item: string) => *} */
    const callback = () => ({
      [Symbol.asyncIterator] () {
        ac.abort(reason);
        throw new Error('re-entry boom');
      },
    });

    const iterator = bufferedAsyncMap(['a'], callback, { errors: 'fail-fast', signal: ac.signal, bufferSize: 1 });

    const flow = collectNextOutcomes(iterator, 3);
    await clock.runAllAsync();

    expectSingleRejectionThenDone(await flow, reason);
  });

  it('discards the second of two racing errors (Promise.all parity)', async () => {
    const errA = new Error('first');
    const errB = new Error('second');
    const callback = sinon.stub()
      .returnsArg(0)
      .onCall(0).rejects(errA)
      .onCall(1).rejects(errB);

    const iterator = bufferedAsyncMap(
      fromArray([0, 1, 2]),
      callback,
      { errors: 'fail-fast', bufferSize: 3 }
    );

    const flow = collectNextOutcomes(iterator, 4);
    await clock.runAllAsync();

    // Exactly one rejection carrying the FIRST error; the second vanishes at
    // the envelope level (its slot is spliced by cleanup) — no
    // AggregateError, no second rejection.
    expectSingleRejectionThenDone(await flow, errA);
  });

  it('source error fails fast', async () => {
    const sourceError = new Error('src-error');

    const iterator = bufferedAsyncMap(
      sourceThatThrows(sourceError),
      async (item) => item,
      { errors: 'fail-fast' }
    );

    /** @type {unknown} */
    let caught;
    const flow = (async () => {
      try {
        // eslint-disable-next-line no-unused-vars
        for await (const _ of iterator) {
          // drain
        }
      } catch (err) {
        caught = err;
      }
    })();

    await clock.runAllAsync();
    await flow;
    chai.expect(caught).to.equal(sourceError);
  });

  it('source.next not called after first error; source.return called once', async () => {
    const reason = new Error('halt');
    const source = yieldValuesOverTime(50, 100);
    const sourceIterator = source[Symbol.asyncIterator]();
    const nextSpy = sinon.spy(sourceIterator, 'next');
    const returnSpy = sinon.spy(sourceIterator, 'return');

    const callback = sinon.stub()
      .returnsArg(0)
      .onCall(0).rejects(reason);

    const iterator = bufferedAsyncMap(
      { [Symbol.asyncIterator]: () => sourceIterator },
      callback,
      { errors: 'fail-fast', bufferSize: 1 }
    );

    /** @type {unknown} */
    let caught;
    const flow = (async () => {
      try {
        // eslint-disable-next-line no-unused-vars
        for await (const _ of iterator) {
          // drain
        }
      } catch (err) {
        caught = err;
      }
    })();

    await clock.runAllAsync();
    await flow;
    chai.expect(caught).to.equal(reason);

    const callsAfterFail = nextSpy.callCount;

    await iterator.next();
    await clock.runAllAsync();

    nextSpy.callCount.should.equal(callsAfterFail);
    returnSpy.should.have.been.calledOnce;
  });

  it('in-flight callbacks observe signal.aborted=true after fail-fast error', async () => {
    const reason = new Error('halt');
    /** @type {AbortSignal | undefined} */
    let captured;

    let callIdx = 0;
    const callback = async (
      /** @type {number} */ item,
      /** @type {{ signal: AbortSignal }} */ { signal }
    ) => {
      const i = callIdx++;
      captured = signal;
      if (i === 1) {
        // Slow second callback so the first failure has time to trigger fail-fast
        // before this one settles.
        await promisableTimeout(500);
        throw reason;
      }
      if (i === 2) {
        await promisableTimeout(2000);
        return item;
      }
      return item;
    };

    const iterator = bufferedAsyncMap(
      yieldValuesOverTime(20, 50),
      callback,
      { errors: 'fail-fast', bufferSize: 4 }
    );

    /** @type {unknown} */
    let caught;
    const flow = (async () => {
      try {
        // eslint-disable-next-line no-unused-vars
        for await (const _ of iterator) {
          // drain
        }
      } catch (err) {
        caught = err;
      }
    })();

    await clock.runAllAsync();
    await flow;
    chai.expect(caught).to.equal(reason);
    chai.expect(captured?.aborted).to.equal(true);
  });

  it('rejected error is the original (not AggregateError)', async () => {
    const reason = new Error('original');
    const callback = sinon.stub()
      .returnsArg(0)
      .onCall(0).rejects(reason);

    /** @type {unknown} */
    let caught;
    const flow = (async () => {
      try {
        // eslint-disable-next-line no-unused-vars
        for await (const _ of bufferedAsyncMap(fromArray([0, 1, 2]), callback, { errors: 'fail-fast' })) {
          // drain
        }
      } catch (err) {
        caught = err;
      }
    })();

    await clock.runAllAsync();
    await flow;
    chai.expect(caught).to.equal(reason);
    chai.expect(caught).to.not.be.instanceOf(AggregateError);
  });

  it('fail-fast works in ordered:true mode', async () => {
    const reason = new Error('ordered-fail');
    const callback = sinon.stub()
      .returnsArg(0)
      .onCall(1).rejects(reason);

    /** @type {unknown} */
    let caught;
    const flow = (async () => {
      try {
        for await (const v of bufferedAsyncMap(
          yieldValuesOverTime(10, 100),
          callback,
          { errors: 'fail-fast', ordered: true, bufferSize: 3 }
        )) {
          // drain — should yield 0 then fail on 1
          chai.expect(v).to.equal(0);
        }
      } catch (err) {
        caught = err;
      }
    })();

    await clock.runAllAsync();
    await flow;
    chai.expect(caught).to.equal(reason);
  });

  // --- Interaction with abort ---

  it('external abort wins over a fail-fast error not yet captured', async () => {
    const externalReason = new Error('external');
    const ac = new AbortController();

    let callIdx = 0;
    const callback = async (/** @type {number} */ item) => {
      const i = callIdx++;
      if (i === 0) return item;
      await promisableTimeout(2000);
      throw new Error('would-have-failed');
    };

    const iterator = bufferedAsyncMap(
      yieldValuesOverTime(10, 50),
      callback,
      { signal: ac.signal, errors: 'fail-fast', bufferSize: 2 }
    );

    const first = iterator.next();
    await clock.tickAsync(60);
    await first;

    ac.abort(externalReason);

    /** @type {unknown} */
    let caught;
    try {
      const n = iterator.next();
      // Handled now, awaited below: it rejects while the clock runs.
      // eslint-disable-next-line promise/prefer-await-to-then -- attached before the rejection, awaited below
      n.catch(() => {});
      await clock.runAllAsync();
      await n;
    } catch (err) {
      caught = err;
    }

    chai.expect(caught).to.equal(externalReason);
  });

  it('external abort wins over queued errors in fail-eventually mode', async () => {
    const externalReason = new Error('external');
    const ac = new AbortController();

    const callback = sinon.stub()
      .returnsArg(0)
      .onCall(0).rejects(new Error('cb-error-A'))
      .onCall(1).rejects(new Error('cb-error-B'));

    const iterator = bufferedAsyncMap(
      yieldValuesOverTime(10, 100),
      callback,
      { signal: ac.signal, bufferSize: 3 }
    );

    // Let some items load and fail in the background; the errors get queued.
    await clock.tickAsync(50);
    ac.abort(externalReason);

    /** @type {unknown} */
    let caught;
    try {
      const n = iterator.next();
      // Handled now, awaited below: it rejects while the clock runs.
      // eslint-disable-next-line promise/prefer-await-to-then -- attached before the rejection, awaited below
      n.catch(() => {});
      await clock.runAllAsync();
      await n;
    } catch (err) {
      caught = err;
    }

    chai.expect(caught).to.equal(externalReason);
    chai.expect(caught).to.not.be.instanceOf(AggregateError);
  });

  // --- Producer-side commit: the first error observed anywhere wins, now ---

  for (const mode of MODES) {
    describe(`commits at the first observed error (mode: ${mode})`, () => {
      it('rejects despite a stalled earlier item', async () => {
        const fatal = new Error('fatal');
        const iterator = bufferedAsyncMap([0, 1, 2], async (item) => {
          if (item === 0) return new Promise(() => {}); // never settles
          await promisableTimeout(10);
          if (item === 1) throw fatal;
          return item;
        }, { mode, errors: 'fail-fast' });

        const first = track(iterator.next());
        await clock.tickAsync(20);

        first.should.deep.equal({ settled: true, rejected: true, value: fatal });
        chai.expect(first.value).to.equal(fatal); // deep.equal does not compare Error identity
        const rest = await collectNextOutcomes(iterator, 2);
        expectSingleRejectionThenDone([{ rejected: true, value: fatal }, ...rest], fatal);
      });

      it("aborts the siblings' signals before anything is pulled", async () => {
        const fatal = new Error('fatal');
        /** @type {AbortSignal[]} */
        const signals = [];
        const iterator = bufferedAsyncMap([0, 1, 2], async (item, { signal }) => {
          signals.push(signal);
          if (item === 1) {
            await promisableTimeout(10);
            throw fatal;
          }
          await promisableTimeout(1000);
          return item;
        }, { mode, errors: 'fail-fast' });

        await clock.tickAsync(5);
        signals.map(signal => signal.aborted).should.deep.equal([false, false, false]);

        await clock.tickAsync(10);
        signals.map(signal => signal.aborted).should.deep.equal([true, true, true]);
        signals.map(signal => signal.reason).should.deep.equal([fatal, fatal, fatal]);

        const flow = collectNextOutcomes(iterator, 3);
        await clock.runAllAsync();
        expectSingleRejectionThenDone(await flow, fatal);
      });

      it('dispatches nothing once an error is committed', async () => {
        const fatal = new Error('fatal');
        /** @type {number[]} */
        const started = [];
        const iterator = bufferedAsyncMap(yieldValuesOverTime(6, 10), async (item) => {
          started.push(item);
          if (item === 0) throw fatal;
          return item;
        }, { mode, errors: 'fail-fast', bufferSize: 4 });

        // Source items 1-3 land at t=10, 20 and 30, after item 0 has failed.
        await clock.tickAsync(100);
        started.should.deep.equal([0]);

        const flow = collectNextOutcomes(iterator, 2);
        await clock.runAllAsync();
        expectSingleRejectionThenDone(await flow, fatal);
        started.should.deep.equal([0]);
      });

      it('delivers the chronologically first observed error, not the earliest in source order', async () => {
        const later = new Error('item 0, fails at t=50');
        const sooner = new Error('item 1, fails at t=10');
        const iterator = bufferedAsyncMap([0, 1, 2], async (item) => {
          await promisableTimeout(item === 0 ? 50 : 10);
          if (item === 0) throw later;
          if (item === 1) throw sooner;
          return item;
        }, { mode, errors: 'fail-fast' });

        const flow = collectNextOutcomes(iterator, 3);
        await clock.runAllAsync();
        expectSingleRejectionThenDone(await flow, sooner);
      });

      it('discards values that settled but were not delivered', async () => {
        const fatal = new Error('fatal');
        const iterator = bufferedAsyncMap([0, 1, 2], async (item) => {
          if (item === 2) {
            await promisableTimeout(10);
            throw fatal;
          }
          return item;
        }, { mode, errors: 'fail-fast' });

        // Items 0 and 1 have settled by t=0; nobody pulls them before the commit.
        await clock.tickAsync(20);
        const flow = collectNextOutcomes(iterator, 4);
        await clock.runAllAsync();
        const outcomes = await flow;
        // The very first pull rejects: neither settled value leaks out
        // before the error, and nothing but done follows it.
        chai.expect(outcomes[0]?.rejected, 'the first pull rejects').to.equal(true);
        chai.expect(outcomes[0]?.value).to.equal(fatal);
        expectSingleRejectionThenDone(outcomes, fatal);
      });

      it('still closes a source that produced a malformed result when an abort listener closes the iterator', async () => {
        const { asyncIterable, asyncIterator } = stubAsyncIterator();
        asyncIterator.next.onCall(0).resolves({ done: false, value: 0 });
        asyncIterator.next.onCall(1).resolves(42); // malformed: not an object
        asyncIterator.return.resolves({ done: true, value: undefined });

        /** @type {import('../index.js').BufferedAsyncIterableIterator<number>} */
        const iterator = bufferedAsyncMap(asyncIterable, async (item, { signal }) => {
          // Runs synchronously inside the commit.
          signal.addEventListener('abort', () => { iterator.return(); });
          await promisableTimeout(100);
          return item;
        }, { mode, errors: 'fail-fast', bufferSize: 2 });

        await clock.runAllAsync();
        asyncIterator.return.callCount.should.equal(1);
      });

      it('still closes a sub-iterator that produced a malformed result when an abort listener closes the iterator', async () => {
        const returnSpy = sinon.spy();

        /** @type {import('../index.js').BufferedAsyncIterableIterator<number>} */
        const iterator = bufferedAsyncMap([0, 1], (item, { signal }) => {
          if (item === 0) {
            return /** @type {AsyncIterable<number>} */ (/** @type {unknown} */ ({
              [Symbol.asyncIterator]: () => ({
                next: async () => 42, // malformed: not an object
                'return': async () => {
                  returnSpy();
                  return { done: true, value: undefined };
                },
              }),
            }));
          }
          // Runs synchronously inside the commit.
          signal.addEventListener('abort', () => { iterator.return(); });
          return (async () => {
            await promisableTimeout(100);
            return item;
          })();
        }, { mode, errors: 'fail-fast', bufferSize: 2 });

        // The unordered and ordered modes materialize the fan-out on a pull.
        const flow = collectNextOutcomes(iterator, 2);
        await clock.runAllAsync();
        await flow;
        returnSpy.callCount.should.equal(1);
      });

      it('swallows a malformed callback-result iterable\'s error when an abort listener closes the iterator during the commit', async () => {
        const malformed = new Error('malformed');
        const { asyncIterable, asyncIterator } = stubAsyncIterator();
        asyncIterator.next.onCall(0).resolves({ done: false, value: 0 });
        asyncIterator.next.onCall(1).resolves({ done: false, value: 1 });
        asyncIterator.next.resolves({ done: true, value: undefined });
        asyncIterator.return.resolves({ done: true, value: undefined });

        /** @type {import('../index.js').BufferedAsyncIterableIterator<number>} */
        const iterator = bufferedAsyncMap(asyncIterable, (item, { signal }) => {
          // Runs synchronously inside the commit (on the pull, where the
          // unordered and ordered modes open the fan-out; at dispatch in
          // eagerly-ordered).
          signal.addEventListener('abort', () => { iterator.return(); });
          if (item === 0) {
            return /** @type {AsyncIterable<number>} */ (/** @type {unknown} */ ({
              [Symbol.asyncIterator] () { throw malformed; },
            }));
          }
          return (async () => {
            await promisableTimeout(100);
            return item;
          })();
        }, { mode, errors: 'fail-fast', bufferSize: 2 });

        const flow = (async () => {
          const outcomes = await collectNextOutcomes(iterator, 2);
          // Delivery waited for cleanup.
          asyncIterator.return.callCount.should.equal(1);
          return outcomes;
        })();
        await clock.runAllAsync();
        const outcomes = await flow;
        outcomes.should.deep.equal([
          { rejected: false, value: { done: true, value: undefined } },
          { rejected: false, value: { done: true, value: undefined } },
        ]);
      });

      it('still rejects a pending next() that took the committed error when the iterator is closed during its cleanup', async () => {
        const fatal = new Error('fatal');
        /** @type {string[]} */
        const log = [];

        /** @returns {AsyncGenerator<number>} */
        async function * source () {
          try {
            yield 0;
            yield 1;
            yield 2;
          } finally {
            await promisableTimeout(50);
            log.push('source finally');
          }
        }

        const iterator = bufferedAsyncMap(source(), async (item) => {
          if (item === 0) throw fatal;
          await promisableTimeout(5);
          return item;
        }, { mode, errors: 'fail-fast', bufferSize: 2 });

        // The pull takes the committed error, then waits for cleanup, which
        // the source's finally holds up for 50 ms.
        const pending = track(iterator.next());
        await clock.tickAsync(10);
        pending.settled.should.equal(false);

        // A close now no longer suppresses the error: that next() took it.
        const closed = track(iterator.return());
        await clock.runAllAsync();
        log.should.deep.equal(['source finally']);
        pending.settled.should.equal(true);
        pending.rejected.should.equal(true);
        chai.expect(pending.value).to.equal(fatal);
        closed.should.deep.equal({ settled: true, rejected: false, value: { done: true, value: undefined } });
        const rest = await collectNextOutcomes(iterator, 2);
        rest.should.deep.equal([
          { rejected: false, value: { done: true, value: undefined } },
          { rejected: false, value: { done: true, value: undefined } },
        ]);
      });

      for (const reentry of /** @type {const} */ (['next', 'return'])) {
        it(`settles every pull once when an abort listener re-enters ${reentry}() during the commit`, async () => {
          const fatal = new Error('fatal');
          /** @type {Array<Promise<Array<{ rejected: boolean, value: unknown }>>>} */
          const reentered = [];

          /** @type {import('../index.js').BufferedAsyncIterableIterator<number>} */
          const iterator = bufferedAsyncMap([0, 1], async (item, { signal }) => {
            if (item === 1) {
              await promisableTimeout(10);
              throw fatal;
            }
            signal.addEventListener('abort', () => {
              reentered.push(reentry === 'next'
                ? collectNextOutcomes(iterator, 2)
                : (async () => [{ rejected: false, value: await iterator.return() }])());
            });
            await promisableTimeout(1000);
            return item;
          }, { mode, errors: 'fail-fast' });

          const flow = collectNextOutcomes(iterator, 2);
          await clock.runAllAsync();
          const reenteredOutcomes = await Promise.all(reentered);
          const outcomes = [...await flow, ...reenteredOutcomes.flat()];

          reentered.length.should.equal(1);
          const rejections = outcomes.filter(o => o.rejected);
          rejections.length.should.be.at.most(1);
          if (reentry === 'next') rejections.map(o => o.value).should.deep.equal([fatal]);
          for (const o of outcomes.filter(o => !o.rejected)) {
            chai.expect(o.value).to.deep.equal({ done: true, value: undefined });
          }
        });
      }
    });
  }

  it('surfaces a fatal later lane despite a slow head (eagerly-ordered, lookahead 1)', async () => {
    const fatal = new Error('fatal');
    /** @type {string[]} */
    const cleanedUp = [];

    const iterator = bufferedAsyncMap([0, 1, 2], async function * (item, { signal }) {
      try {
        if (item === 0) {
          await abortableSleep(1000, signal); // slow head that honours its signal
          yield 'head';
          return;
        }
        // The expensive work precedes the first yield, so it runs within
        // the lookahead while the head is still busy.
        await abortableSleep(10, signal);
        if (item === 2) throw fatal;
        yield `lane ${item}`;
      } finally {
        cleanedUp.push(`finally ${item}`);
      }
    }, { mode: 'eagerly-ordered', errors: 'fail-fast', lookahead: 1 });

    const first = track(iterator.next());
    await clock.tickAsync(20);

    first.should.deep.equal({ settled: true, rejected: true, value: fatal });
    chai.expect(first.value).to.equal(fatal); // deep.equal does not compare Error identity
    cleanedUp.toSorted().should.deep.equal(['finally 0', 'finally 1', 'finally 2']);
    const rest = await collectNextOutcomes(iterator, 2);
    rest.should.deep.equal([
      { rejected: false, value: { done: true, value: undefined } },
      { rejected: false, value: { done: true, value: undefined } },
    ]);
  });

  it('commits promptly but delivers only after cleanup when an earlier generator is wedged', async () => {
    const fatal = new Error('fatal');
    /** @type {AbortSignal[]} */
    const signals = [];

    const iterator = bufferedAsyncMap([0, 1], async function * (item, { signal }) {
      signals.push(signal);
      if (item === 0) {
        await promisableTimeout(1000); // ignores its signal: return() queues behind this
        yield 'head';
        return;
      }
      await promisableTimeout(10);
      throw fatal;
    }, { mode: 'eagerly-ordered', errors: 'fail-fast' });

    const first = track(iterator.next());
    await clock.tickAsync(20);

    // Committed: every signal aborted with the error. Not yet delivered:
    // cleanup awaits the wedged generator's return().
    signals.map(signal => signal.reason).should.deep.equal([fatal, fatal]);
    first.settled.should.equal(false);

    await clock.tickAsync(1000);
    first.should.deep.equal({ settled: true, rejected: true, value: fatal });
    chai.expect(first.value).to.equal(fatal); // deep.equal does not compare Error identity
  });

  it('delivers by the cleanupTimeout when an earlier generator is wedged', async () => {
    const fatal = new Error('fatal');

    const iterator = bufferedAsyncMap([0, 1], async function * (item) {
      if (item === 0) {
        await promisableTimeout(1000);
        yield 'head';
        return;
      }
      await promisableTimeout(10);
      throw fatal;
    }, { mode: 'eagerly-ordered', errors: 'fail-fast', cleanupTimeout: 50 });

    const first = track(iterator.next());
    await clock.tickAsync(55);
    first.settled.should.equal(false);
    await clock.tickAsync(10);
    first.should.deep.equal({ settled: true, rejected: true, value: fatal });
    chai.expect(first.value).to.equal(fatal); // deep.equal does not compare Error identity
  });

  it('swallows a committed error when the iterator is closed before it is pulled', async () => {
    const fatal = new Error('fatal');
    const iterator = bufferedAsyncMap([0, 1], async (item) => {
      if (item === 1) throw fatal;
      await promisableTimeout(100);
      return item;
    }, { errors: 'fail-fast' });

    await clock.tickAsync(1);
    const closed = await iterator.return();
    closed.should.deep.equal({ done: true, value: undefined });
    const rest = await collectNextOutcomes(iterator, 2);
    rest.should.deep.equal([
      { rejected: false, value: { done: true, value: undefined } },
      { rejected: false, value: { done: true, value: undefined } },
    ]);
  });

  it('a later external abort does not replace a committed error', async () => {
    const fatal = new Error('fatal');
    const ac = new AbortController();
    const iterator = bufferedAsyncMap([0, 1], async (item) => {
      if (item === 1) throw fatal;
      await promisableTimeout(100);
      return item;
    }, { errors: 'fail-fast', signal: ac.signal });

    await clock.tickAsync(1);
    ac.abort(new Error('external'));

    const flow = collectNextOutcomes(iterator, 2);
    await clock.runAllAsync();
    expectSingleRejectionThenDone(await flow, fatal);
  });

  describe('errors: fail-fast — bookkeeping before the commit', () => {
    for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
      it(`never return()s a sub-iterator whose next() rejected, even when an abort listener closes the stream (mode: ${mode})`, async () => {
        const boom = new Error('sub-iterator next() rejected');
        const returnSpy = sinon.spy(async () => /** @type {IteratorResult<string, undefined>} */ ({ done: true, value: undefined }));
        /** @type {AsyncIterator<string>} */
        const rejecting = {
          next: async () => { throw boom; },
          'return': returnSpy,
        };

        /** @type {import('../index.js').BufferedAsyncIterableIterator<string> | undefined} */
        let mapped;
        // eslint-disable-next-line prefer-const -- assigned after the callback closure that closes it
        mapped = bufferedAsyncMap([0], (_item, { signal }) => {
          // The commit's synchronous listener closes the stream from inside it.
          signal.addEventListener('abort', () => { mapped?.return(); });
          return { [Symbol.asyncIterator]: () => rejecting };
        }, { mode, errors: 'fail-fast' });

        const outcomes = await collectNextOutcomes(mapped, 2);
        outcomes.every(o => !o.rejected || o.value === boom).should.equal(true);
        // A rejecting next() closed the iterator per protocol: for-await never
        // calls return() after it.
        returnSpy.should.not.have.been.called;
      });
    }

    it('does not step a shared iterator again for a later holder once a fail-fast error is observed (mode: eagerly-ordered)', async () => {
      const boom = new Error('shared next() rejected');
      let nextCalls = 0;
      /** @type {AsyncIterableIterator<number>} */
      const shared = {
        [Symbol.asyncIterator] () { return shared; },

        async next () {
          nextCalls += 1;
          throw boom;
        },
        'return': async () => ({ done: true, value: undefined }),
      };

      const mapped = bufferedAsyncMap([0, 1], () => shared, { mode: 'eagerly-ordered', errors: 'fail-fast' });
      const outcomes = await collectNextOutcomes(mapped, 2);

      outcomes.should.deep.equal([
        { rejected: true, value: boom },
        { rejected: false, value: { done: true, value: undefined } },
      ]);
      chai.expect(outcomes[0]?.value).to.equal(boom);
      nextCalls.should.equal(1, 'item 1 holds the same iterator; after the fail-fast error nothing new is pulled');
    });
  });
});
