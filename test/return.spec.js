/* eslint-disable promise/prefer-await-to-then */

import chai from 'chai';
import chaiAsPromised from 'chai-as-promised';
import chaiQuantifiers from 'chai-quantifiers';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import {
  bufferedAsyncMap,
} from '../index.js';
import {
  collectNextOutcomes,
  promisableTimeout,
  yieldValuesOverTime,
} from './utils.js';

chai.use(chaiAsPromised);
chai.use(chaiQuantifiers);
chai.use(sinonChai);

chai.should();

/**
 * A never-exhausting source whose .return() is held open by a gate.
 *
 * @param {() => void} [onReturn] foreign code run synchronously inside .return()
 * @returns {{ source: AsyncIterable<number>, releaseCleanup: () => void, returnCalls: () => number, cleanupSettled: () => boolean }}
 */
function gatedSource (onReturn) {
  /** @type {PromiseWithResolvers<void>} */
  const gate = Promise.withResolvers();
  let returnCalls = 0;
  let cleanupSettled = false;

  /** @type {AsyncIterator<number>} */
  const sourceIterator = {
    next: async () => ({ done: false, value: 1 }),
    'return': async () => {
      returnCalls += 1;
      onReturn?.();
      await gate.promise;
      cleanupSettled = true;
      return { done: true, value: undefined };
    },
  };

  return {
    source: { [Symbol.asyncIterator]: () => sourceIterator },
    releaseCleanup: () => gate.resolve(),
    returnCalls: () => returnCalls,
    cleanupSettled: () => cleanupSettled,
  };
}

/**
 * @param {Promise<unknown>} promise
 * @returns {() => boolean} whether the promise has settled (either way)
 */
function trackSettled (promise) {
  let settled = false;
  (async () => {
    await Promise.allSettled([promise]);
    settled = true;
  })();
  return () => settled;
}

/**
 * A running generator, as a callback would hand it off, whose
 * Symbol.asyncIterator is a getter that throws on its first read — next
 * and return stay callable (inherited) — with its return() calls counted.
 *
 * @param {Error} boom
 * @param {() => void} [beforeThrow]
 * @returns {Promise<{ handedOff: AsyncGenerator<string>, state: { finalized: boolean, returnCalls: number } }>}
 */
const runningWithThrowingGetter = async (boom, beforeThrow) => {
  const state = { finalized: false, returnCalls: 0 };

  async function * running () {
    try {
      yield 'started';
      yield 'never-delivered';
    } finally {
      state.finalized = true;
    }
  }

  const handedOff = running();
  await handedOff.next(); // the callback has already started it

  const protoReturn = handedOff.return;
  Object.defineProperties(handedOff, {
    [Symbol.asyncIterator]: {
      get () {
        beforeThrow?.();
        throw boom;
      },
    },
    'return': {
      value: (/** @type {unknown[]} */ ...args) => {
        state.returnCalls += 1;
        return Reflect.apply(protoReturn, handedOff, args);
      },
    },
  });

  return { handedOff, state };
};

describe('bufferedAsyncMap() AsyncInterface return()', () => {
  const count = 6;

  /** @type {import('sinon').SinonFakeTimers} */
  let clock;
  /** @type {AsyncIterable<number>} */
  let baseAsyncIterable;
  /** @type {number[]} */
  let expectedResult;

  beforeEach(() => {
    clock = sinon.useFakeTimers();
    baseAsyncIterable = yieldValuesOverTime(count, (i) => i % 2 === 1 ? 2000 : 100);

    expectedResult = [];
    for (let i = 0; i < count; i++) {
      expectedResult.push(i);
    }
  });

  afterEach(() => {
    sinon.restore();
  });

  it('should end the iterator when called', async () => {
    const iterator = bufferedAsyncMap(baseAsyncIterable, async (item) => item);

    await iterator.next().should.eventually.deep.equal({ value: 0 });

    const returnValue = iterator.return();
    const nextAfterReturn = iterator.next();

    await clock.runAllAsync();

    await returnValue.should.eventually.deep.equal({ done: true, value: undefined });
    await nextAfterReturn.should.eventually.deep.equal({ done: true, value: undefined });
  });

  it('should not dispatch the callback for a source pull that settles after close', async () => {
    // A pull already in flight when return() runs has irrevocably consumed
    // its item, but the closed iterator resolves done forever — dispatching
    // would start fresh callback work (side effects included) whose result
    // nothing can deliver. Both non-eager modes drop the item, matching the
    // eager arm (which pins its own drop in test/eager.spec.js).
    for (const ordered of [false, true]) {
      /** @type {PromiseWithResolvers<void>} */
      const secondPullGate = Promise.withResolvers();
      let pulls = 0;
      const callbackSpy = sinon.spy();

      const source = {
        [Symbol.asyncIterator] () { return this; },
        /** @returns {Promise<IteratorResult<number, undefined>>} */
        next () {
          pulls += 1;
          return pulls === 1
            ? Promise.resolve(/** @type {IteratorResult<number, undefined>} */ ({ done: false, value: 1 }))
            : secondPullGate.promise.then(() => /** @type {IteratorResult<number, undefined>} */ ({ done: false, value: 2 }));
        },
        'return': async () => /** @type {IteratorResult<number, undefined>} */ ({ done: true, value: undefined }),
      };

      const iterator = bufferedAsyncMap(source, async (/** @type {number} */ item) => {
        callbackSpy(item);
        return item;
      }, { bufferSize: 1, ordered });

      await iterator.next(); // deliver item 1; the refill starts pull #2
      await iterator.return(); // close while pull #2 is still in flight
      secondPullGate.resolve(); // now let pull #2 settle with item 2
      await clock.tickAsync(0);

      pulls.should.equal(2, `ordered: ${ordered} — pull #2 must have been in flight for the drop to be exercised`);
      callbackSpy.should.have.been.calledOnceWithExactly(1);
    }
  });

  describe('eagerly-ordered: nothing new starts after close', () => {
    it('does not dispatch the callback for a source pull that settles after close', async () => {
      /** @type {PromiseWithResolvers<void>} */
      const secondPullGate = Promise.withResolvers();
      let pulls = 0;
      const callbackSpy = sinon.spy();

      const source = {
        [Symbol.asyncIterator] () { return this; },
        /** @returns {Promise<IteratorResult<number, undefined>>} */
        next () {
          pulls += 1;
          return pulls === 1
            ? Promise.resolve(/** @type {IteratorResult<number, undefined>} */ ({ done: false, value: 1 }))
            : secondPullGate.promise.then(() => /** @type {IteratorResult<number, undefined>} */ ({ done: false, value: 2 }));
        },
        'return': async () => /** @type {IteratorResult<number, undefined>} */ ({ done: true, value: undefined }),
      };

      // bufferSize 2: both lanes' source pulls start at construction.
      const iterator = bufferedAsyncMap(source, async (/** @type {number} */ item) => {
        callbackSpy(item);
        return item;
      }, { bufferSize: 2, mode: 'eagerly-ordered' });

      const first = await iterator.next();
      first.should.have.property('value', 1);
      await iterator.return(); // close while pull #2 is still in flight
      secondPullGate.resolve();
      await clock.tickAsync(0);

      pulls.should.equal(2, 'pull #2 must have been in flight for the drop to be exercised');
      callbackSpy.should.have.been.calledOnceWithExactly(1);
    });

    for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
      for (const closer of /** @type {const} */ (['return()', 'an undelivered abort'])) {
        it(`closes an iterator a fan-out settles to after ${closer}, even one without Symbol.asyncIterator (mode: ${mode})`, async () => {
        /** @type {PromiseWithResolvers<void>} */
          const settleGate = Promise.withResolvers();
          const returnSpy = sinon.spy(async () => ({ done: true, value: undefined }));
          const controller = new AbortController();
          const reason = new Error('aborted');
          // A running iterator: callable next/return, no Symbol.asyncIterator.
          const handedOff = {
            next: async () => ({ done: false, value: 'never-delivered' }),
            'return': returnSpy,
          };

          const iterator = bufferedAsyncMap([0], () => {
          // Fans out at dispatch (callable member), settles after close to
          // the bare iterator above.
            const hybrid = {
              [Symbol.asyncIterator] () { return handedOff; },
              /** @param {(value: unknown) => void} resolve */
              // eslint-disable-next-line unicorn/no-thenable
              then (resolve) {
                // eslint-disable-next-line promise/catch-or-return -- the gate never rejects
                settleGate.promise.then(() => resolve(handedOff));
              },
            };
            return /** @type {AsyncIterable<string>} */ (/** @type {unknown} */ (hybrid));
          }, { bufferSize: 2, mode, signal: controller.signal });

          await clock.tickAsync(0); // the callback has been dispatched
          if (closer === 'return()') {
            await iterator.return();
          } else {
            controller.abort(reason); // no pull parked: stays undelivered
          }
          settleGate.resolve();
          await clock.tickAsync(0);

          returnSpy.should.have.been.calledOnce;
          if (closer !== 'return()') {
            const delivery = await iterator.next().catch(err => ({ rejectedWith: err }));
            chai.expect(delivery).to.have.property('rejectedWith', reason);
          }
        });
      }
    }
  });

  it('should resolve return(value) to { done: true, value } per the iterator protocol', async () => {
    const iterator = bufferedAsyncMap(baseAsyncIterable, async (item) => item);

    await iterator.next().should.eventually.deep.equal({ value: 0 });

    // return(value) reflects the passed argument...
    const firstReturn = iterator.return('sentinel');
    await clock.runAllAsync();
    await firstReturn.should.eventually.deep.equal({ done: true, value: 'sentinel' });

    // ...and each subsequent call reflects its own argument (not "remembered").
    const secondReturn = iterator.return('other');
    await clock.runAllAsync();
    await secondReturn.should.eventually.deep.equal({ done: true, value: 'other' });

    // A no-argument return() still resolves to { done: true, value: undefined }.
    const bareReturn = iterator.return();
    await clock.runAllAsync();
    await bareReturn.should.eventually.deep.equal({ done: true, value: undefined });
  });

  it('should await a thenable return(value) argument', async () => {
    const iterator = bufferedAsyncMap(baseAsyncIterable, async (item) => item);

    const returnValue = iterator.return(Promise.resolve('awaited'));
    await clock.runAllAsync();

    await returnValue.should.eventually.deep.equal({ done: true, value: 'awaited' });
  });

  it('should call the source iterator return() only once across repeated return() calls', async () => {
    const source = yieldValuesOverTime(count, (i) => i % 2 === 1 ? 2000 : 100);
    const sourceIterator = source[Symbol.asyncIterator]();
    const returnSpy = sinon.spy(sourceIterator, 'return');

    const iterator = bufferedAsyncMap(
      { [Symbol.asyncIterator]: () => sourceIterator },
      async (item) => item
    );

    await iterator.next().should.eventually.deep.equal({ value: 0 });

    const first = iterator.return('a');
    const second = iterator.return('b');
    await clock.runAllAsync();

    await first.should.eventually.deep.equal({ done: true, value: 'a' });
    await second.should.eventually.deep.equal({ done: true, value: 'b' });
    returnSpy.should.have.been.calledOnce;
  });

  it('should still run cleanup when return(value) receives a rejecting promise', async () => {
    const source = yieldValuesOverTime(count, (i) => i % 2 === 1 ? 2000 : 100);
    const sourceIterator = source[Symbol.asyncIterator]();
    const returnSpy = sinon.spy(sourceIterator, 'return');

    const iterator = bufferedAsyncMap(
      { [Symbol.asyncIterator]: () => sourceIterator },
      async (item) => item
    );

    await iterator.next().should.eventually.deep.equal({ value: 0 });

    const rejection = new Error('rejecting return value');
    // Pre-attach a no-op catch so node doesn't see an unhandled rejection
    // before iterator.return() consumes the promise.
    const rejecting = Promise.reject(rejection);
    rejecting.catch(() => {});

    const returnResult = iterator.return(rejecting).catch(err => ({ rejectedWith: err }));
    await clock.runAllAsync();
    const outcome = await returnResult;

    // The rejection propagates — matching native AsyncGenerator behaviour.
    outcome.should.deep.equal({ rejectedWith: rejection });

    // ...AND cleanup ran: source.return() was called exactly once, even
    // though the awaited value rejected before reaching markAsEnded.
    returnSpy.should.have.been.calledOnce;

    // Subsequent .next() returns done — the iterator is closed.
    await iterator.next().should.eventually.deep.equal({ done: true, value: undefined });
  });

  it('should reject a plain close with a sync-throwing source .return(), still closing the rest', async () => {
    const cleanupError = new Error('explode during return');
    const healthyReturn = sinon.stub().resolves({ done: true, value: undefined });
    const explodingReturn = sinon.stub().throws(cleanupError);

    // Two main-iter values; .return() on this source throws synchronously
    // (mimics e.g. a release() that ran some sync teardown before returning
    // a promise — or a buggy getter).
    /** @type {AsyncIterator<number>} */
    const explodingSource = {
      next: sinon.stub().resolves({ value: 1, done: false }),
      'return': explodingReturn,
    };
    /** @type {AsyncIterable<number>} */
    const explodingIterable = { [Symbol.asyncIterator]: () => explodingSource };

    // The callback returns a healthy sub-iterator, so markAsEnded calls
    // .return() on both the main (throwing) and a sub-iterator (healthy).
    const iterator = bufferedAsyncMap(explodingIterable, () => ({
      [Symbol.asyncIterator]: () => ({
        next: sinon.stub().resolves({ value: 'a', done: false }),
        'return': healthyReturn,
      }),
    }));

    await iterator.next().should.eventually.deep.equal({ value: 'a' });
    // A plain first close rejects with the return() error, as a native
    // for-await break does (AsyncIteratorClose), even though the source's
    // .return() threw synchronously...
    const outcome = await iterator.return().catch(err => ({ rejectedWith: err }));
    chai.expect(outcome).to.have.property('rejectedWith', cleanupError);
    // ...and every other iterator is still closed (each fan-out shares
    // this stub).
    healthyReturn.should.have.been.called;
    explodingReturn.should.have.been.calledOnce;
    await iterator.next().should.eventually.deep.equal({ done: true, value: undefined });
  });

  it('should still close a source that produced a malformed result', async () => {
    const sourceReturn = sinon.stub().resolves({ done: true, value: undefined });

    // A source whose second next() resolves to a non-object (driver bug).
    // The malformed result surfaces as a TypeError, but the source is still
    // nominally open — an explicit return() must .return() it (pre-fix, the
    // malformed arm marked the source done and cleanup skipped it entirely).
    /** @type {AsyncIterator<number>} */
    const malformedSource = {
      next: sinon.stub()
        .resolves(/** @type {*} */ ('wow'))
        .onFirstCall().resolves({ value: 1, done: false }),
      'return': sourceReturn,
    };
    /** @type {AsyncIterable<number>} */
    const malformedIterable = { [Symbol.asyncIterator]: () => malformedSource };

    const iterator = bufferedAsyncMap(malformedIterable, async (item) => item, { bufferSize: 2 });

    await iterator.next().should.eventually.deep.equal({ value: 1 });
    await iterator.return().should.eventually.deep.equal({ done: true, value: undefined });

    sourceReturn.should.have.been.calledOnce;
  });

  it('should still close a sub-iterator that produced a malformed result', async () => {
    const subReturn = sinon.stub().resolves({ done: true, value: undefined });

    /** @type {(item: string) => AsyncIterable<string>} */
    const callback = () => ({
      [Symbol.asyncIterator]: () => ({
        next: sinon.stub()
          .resolves(/** @type {*} */ ('wow'))
          .onFirstCall().resolves({ value: 'sub-a', done: false }),
        'return': subReturn,
      }),
    });

    const iterator = bufferedAsyncMap(['x'], callback, { bufferSize: 2 });

    await iterator.next().should.eventually.deep.equal({ value: 'sub-a' });
    await iterator.return().should.eventually.deep.equal({ done: true, value: undefined });

    subReturn.should.have.been.calledOnce;
  });

  it('closes synchronously when return() receives a pending thenable', async () => {
    const source = yieldValuesOverTime(6, 100);
    const sourceIterator = source[Symbol.asyncIterator]();
    const nextSpy = sinon.spy(sourceIterator, 'next');

    const iterator = bufferedAsyncMap(
      { [Symbol.asyncIterator]: () => sourceIterator },
      async (item) => item,
      { bufferSize: 2 }
    );

    const flow = (async () => {
      await iterator.next();
      const pullsAtReturn = nextSpy.callCount;

      // return() with a slow thenable: the iterator must close NOW — native
      // AsyncGenerator queues the requests, so a concurrent next() gets
      // { done: true } and no further source pulls happen while the
      // argument settles. Pre-fix the await window left the iterator open:
      // next() kept yielding and fillQueue kept pulling.
      const returned = iterator.return(promisableTimeout(5000).then(() => 42));
      const during = await iterator.next();

      const returnResult = await returned;
      return { during, returnResult, extraPulls: nextSpy.callCount - pullsAtReturn };
    })();

    await clock.runAllAsync();
    const { during, extraPulls, returnResult } = await flow;

    during.should.deep.equal({ done: true, value: undefined });
    returnResult.should.deep.equal({ done: true, value: 42 });
    extraPulls.should.equal(0);
  });

  it('resolves a parked next() only after the closing cleanup has settled', async () => {
    let finallySettled = false;

    /** @returns {AsyncIterable<number>} */
    async function * source () {
      try {
        yield 0;
        await promisableTimeout(10_000);
        yield 1;
      } finally {
        await promisableTimeout(50);
        finallySettled = true;
      }
    }

    const iterator = bufferedAsyncMap(source(), async (item) => item, { bufferSize: 1 });

    const flow = (async () => {
      await iterator.next();

      // Consumer parks on the slow source; a separate task closes the
      // iterator. Native AsyncGenerator queues the requests, so the parked
      // pull must not resolve { done: true } while the source's finally is
      // still running — pre-fix the woken pull hit markAsEnded as a second
      // closer and resolved immediately, letting the consumer's scope exit
      // ~10s before cleanup settled.
      const parked = iterator.next();
      const closer = iterator.return();

      const result = await parked;
      const settledAtParkResolve = finallySettled;

      await closer;
      return { result, settledAtParkResolve };
    })();

    await clock.runAllAsync();
    const { result, settledAtParkResolve } = await flow;

    result.should.deep.equal({ done: true, value: undefined });
    settledAtParkResolve.should.equal(true);
  });

  describe('reentrant close from foreign code run by cleanup', () => {
    // Cleanup runs foreign code synchronously (abort listeners, the source's
    // .return()); a close re-entered from it must await that same cleanup.

    it('makes a close re-entered from the source .return() wait for cleanup', async () => {
      /** @type {Promise<unknown> | undefined} */
      let reentrantClose;

      const gated = gatedSource(() => {
        reentrantClose = iterator.return();
      });

      const iterator = bufferedAsyncMap(gated.source, async (item) => item, { bufferSize: 1 });

      await iterator.next().should.eventually.deep.equal({ value: 1 });

      const outerSettled = trackSettled(iterator.return());
      chai.expect(reentrantClose).to.not.equal(undefined);
      const reentrantSettled = trackSettled(/** @type {Promise<unknown>} */ (reentrantClose));

      await clock.runAllAsync();

      outerSettled().should.equal(false);
      reentrantSettled().should.equal(false);

      gated.releaseCleanup();
      await clock.runAllAsync();

      gated.cleanupSettled().should.equal(true);
      outerSettled().should.equal(true);
      reentrantSettled().should.equal(true);
      gated.returnCalls().should.equal(1);
    });

    it('makes a re-entered close wait for cleanup whichever closer starts or re-enters it', async () => {
      /** @type {Array<[name: string, close: (it: import('../index.js').BufferedAsyncIterableIterator<number>) => Promise<unknown>]>} */
      const closers = [
        ['return()', (it) => it.return()],
        ['throw()', (it) => it.throw(new Error('closing throw')).catch(() => {})],
        ['Symbol.asyncDispose', (it) => it[Symbol.asyncDispose]()],
      ];

      for (const [outerName, outerClose] of closers) {
        for (const [innerName, innerClose] of closers) {
          const label = `${outerName} re-entered by ${innerName}`;
          /** @type {Promise<unknown> | undefined} */
          let reentrantClose;

          const gated = gatedSource(() => {
            reentrantClose = innerClose(iterator);
          });

          const iterator = bufferedAsyncMap(gated.source, async (item) => item, { bufferSize: 1 });
          await iterator.next();

          const outerSettled = trackSettled(outerClose(iterator));
          const reentrantSettled = trackSettled(/** @type {Promise<unknown>} */ (reentrantClose));

          await clock.runAllAsync();
          chai.expect([outerSettled(), reentrantSettled()], label).to.deep.equal([false, false]);

          gated.releaseCleanup();
          await clock.runAllAsync();
          chai.expect([outerSettled(), reentrantSettled()], label).to.deep.equal([true, true]);
          chai.expect(gated.returnCalls(), label).to.equal(1);
        }
      }
    });

    it('lets cleanupTimeout break a source .return() that awaits its own close', async () => {
      // Self-dependency: cleanup awaits the hook, the hook awaits cleanup —
      // neither settles without a deadline (as with a native generator).
      let returnCalls = 0;
      /** @type {AsyncIterator<number>} */
      const sourceIterator = {
        next: async () => ({ done: false, value: 1 }),
        'return': async () => {
          returnCalls += 1;
          await iterator.return();
          return { done: true, value: undefined };
        },
      };

      const iterator = bufferedAsyncMap({ [Symbol.asyncIterator]: () => sourceIterator }, async (item) => item, { bufferSize: 1, cleanupTimeout: 500 });
      await iterator.next();

      const closeSettled = trackSettled(iterator.return());

      await clock.tickAsync(499);
      closeSettled().should.equal(false);

      await clock.tickAsync(1);
      closeSettled().should.equal(true);
      returnCalls.should.equal(1);
    });

    it('makes a close re-entered from a per-callback abort listener wait for cleanup', async () => {
      /** @type {Array<Promise<unknown>>} */
      const reentrantCloses = [];

      const gated = gatedSource();

      const iterator = bufferedAsyncMap(gated.source, (_item, { signal }) => {
        signal.addEventListener('abort', () => {
          reentrantCloses.push(iterator.return());
        }, { once: true });
        // Never settles: the callbacks are still in flight at close.
        return new Promise(() => {});
      }, { bufferSize: 3 });

      // Let the construction-time pulls settle so all three callbacks are
      // dispatched (and their abort listeners attached) before the close.
      await clock.runAllAsync();

      const outerSettled = trackSettled(iterator.return());
      reentrantCloses.length.should.equal(3);
      const reentrantSettled = reentrantCloses.map(close => trackSettled(close));

      await clock.runAllAsync();

      outerSettled().should.equal(false);
      reentrantSettled.map(isSettled => isSettled()).should.deep.equal([false, false, false]);

      gated.releaseCleanup();
      await clock.runAllAsync();

      gated.cleanupSettled().should.equal(true);
      outerSettled().should.equal(true);
      reentrantSettled.map(isSettled => isSettled()).should.deep.equal([true, true, true]);
      gated.returnCalls().should.equal(1);
    });
  });

  // Cleanup closes the source and every live sub-iterator once each, with
  // several live at once. The order of those return() calls is unspecified
  // (all are called concurrently), so only the set is asserted; which error
  // a close surfaces is pinned by test/return-errors.spec.js.
  for (const { expected, mode } of /** @type {const} */ ([
    { mode: 'unordered', expected: ['source', 'sub4', 'sub3', 'sub2', 'sub1'] },
    { mode: 'ordered', expected: ['sub2', 'sub3', 'sub4', 'source', 'sub1'] },
    { mode: 'eagerly-ordered', expected: ['source', 'sub1', 'sub2', 'sub3', 'sub4'] },
  ])) {
    it(`closes the source and every live sub-iterator exactly once (mode: ${mode})`, async () => {
      /** @type {string[]} */
      const closed = [];

      /**
       * @param {string} name
       * @param {number} values
       * @returns {AsyncIterableIterator<string>}
       */
      const makeIterator = (name, values) => {
        let step = 0;
        return {
          [Symbol.asyncIterator] () { return this; },
          next: async () => (step++ < values ? { done: false, value: `${name}:${step}` } : { done: true, value: undefined }),
          'return': async () => {
            closed.push(name);
            return { done: true, value: undefined };
          },
        };
      };

      const iterator = bufferedAsyncMap(makeIterator('source', 6), (item) => makeIterator(`sub${item.slice('source:'.length)}`, 100), { bufferSize: 4, mode });

      for (let pulls = 0; pulls < 8; pulls++) await iterator.next();
      await iterator.return();

      closed.should.have.members(expected);
    });
  }

  it('closes the ordered rotation once each when the source sits in it twice', async () => {
    // Items 0 and 3 hand the source back as their result and item 2 hands out
    // another iterable. Item 1's rejection is captured (fail-eventually), so
    // the drain joins items 2 and 3 without stepping them: the ordered
    // rotation holds the source, shared, the source. The source's one step as
    // a sub-iterator, started when item 0 joined, is held until item 3 joins
    // and then ends it, so the source leaves the rotation while it is in it
    // twice. Its newest occurrence must be the one that leaves, which leaves
    // the source and shared, each closed once (in an unspecified order).
    /** @type {string[]} */
    const events = [];
    let asyncIteratorCalls = 0;
    let calls = 0;
    let joined = false;
    /** @type {(() => void) | undefined} */
    let settleHeldStep;

    /** @type {AsyncIterableIterator<number>} */
    const source = {
      [Symbol.asyncIterator] () {
        asyncIteratorCalls += 1;
        // The first call is bufferedAsyncMap's own; the second is item 0
        // joining, the third item 3.
        if (asyncIteratorCalls === 2) joined = true;
        if (asyncIteratorCalls === 3) settleHeldStep?.();
        return this;
      },
      next () {
        const step = calls++;
        if (step === 1) return Promise.reject(new Error('source-fail'));
        if (joined && !settleHeldStep) {
          return new Promise(resolve => {
            settleHeldStep = () => resolve({ done: true, value: undefined });
          });
        }
        return Promise.resolve(step < 4 ? { done: false, value: step } : { done: true, value: undefined });
      },
      'return': async () => {
        events.push('source.return');
        return { done: true, value: undefined };
      },
    };

    /** @type {AsyncIterableIterator<number>} */
    const shared = {
      [Symbol.asyncIterator] () { return this; },
      next: async () => {
        events.push('shared.next');
        return { done: false, value: -1 };
      },
      'return': async () => {
        events.push('shared.return');
        return { done: true, value: undefined };
      },
    };

    const iterator = bufferedAsyncMap(source, (item) => (item === 2 ? shared : source), { bufferSize: 6, mode: 'ordered' });

    const outcome = await iterator.next().catch(err => ({ rejectedWith: err }));

    outcome.should.have.nested.property('rejectedWith.message', 'source-fail');
    asyncIteratorCalls.should.equal(3);
    events.should.have.members(['shared.return', 'source.return']);
  });

  for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
    it(`does not call return() on a source that has already reported done (mode: ${mode})`, async () => {
      // The prefetch reaches the end of the source before the consumer
      // closes: an exhausted source is owed no return(), as for-await calls
      // none on an iterator that reported done.
      let sourceReturns = 0;
      let pulls = 0;

      /** @type {AsyncIterableIterator<number>} */
      const source = {
        [Symbol.asyncIterator] () { return this; },
        next: async () => {
          const step = pulls++;
          return step < 3 ? { done: false, value: step } : { done: true, value: undefined };
        },
        'return': async () => {
          sourceReturns += 1;
          return { done: true, value: undefined };
        },
      };

      const iterator = bufferedAsyncMap(source, async (item) => item, { bufferSize: 6, mode });

      const first = iterator.next();
      await clock.tickAsync(0);
      const firstResult = await first;
      chai.expect(firstResult.value).to.equal(0);
      pulls.should.be.above(3);

      const closed = await iterator.return();

      closed.should.deep.equal({ done: true, value: undefined });
      sourceReturns.should.equal(0);
    });
  }

  it('should be called when a loop breaks', async () => {
    const iterator = bufferedAsyncMap(baseAsyncIterable, async (item) => item, { bufferSize: 3 });
    const returnSpy = sinon.spy(iterator, 'return');
    const throwSpy = sinon.spy(iterator, 'throw');

    const promisedResult = (async () => {
      // eslint-disable-next-line no-unreachable-loop
      for await (const value of iterator) {
        value.should.equal(0);
        break;
      }

      return Date.now();
    })();

    await clock.runAllAsync();

    const duration = await promisedResult;

    await iterator.next().should.eventually.deep.equal({ done: true, value: undefined });
    duration.should.equal(2200);

    returnSpy.should.have.been.calledOnceWithExactly();
    throwSpy.should.not.have.been.called;
  });

  it('should be called when a loop throws', async () => {
    const iterator = bufferedAsyncMap(baseAsyncIterable, async (item) => item);
    const returnSpy = sinon.spy(iterator, 'return');
    const throwSpy = sinon.spy(iterator, 'throw');
    const errorToThrow = new Error('Yet another error');

    const promisedResult = (async () => {
      // eslint-disable-next-line no-unreachable-loop
      for await (const value of iterator) {
        value.should.equal(0);
        throw errorToThrow;
      }

      return Date.now();
    })()
      .then(() => false, () => true);

    await clock.runAllAsync();

    returnSpy.should.have.been.calledOnceWithExactly();
    throwSpy.should.not.have.been.called;

    await promisedResult.should.eventually.equal(true);
    await iterator.next().should.eventually.deep.equal({ done: true, value: undefined });
  });

  for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
    it(`releases a sub-iterator whose [Symbol.asyncIterator]() re-enters the close, before any closer resolves (mode: ${mode})`, async () => {
      /** @type {import('../index.js').BufferedAsyncIterableIterator<number>} */
      // eslint-disable-next-line prefer-const -- assigned after the iterable that re-enters it
      let iterator;
      /** @type {Promise<unknown> | undefined} */
      let reentered;
      /** @type {string[]} */
      const log = [];
      /** @type {PromiseWithResolvers<void>} */
      const release = Promise.withResolvers();

      const returnStub = sinon.stub().callsFake(async () => {
        await release.promise;
        log.push('released');
        return { done: true, value: undefined };
      });

      /** @type {AsyncIterable<number>} */
      const iterable = {
        [Symbol.asyncIterator] () {
          reentered = iterator.return().then(() => log.push('return resolved'));
          return { next: async () => ({ done: false, value: 1 }), 'return': returnStub };
        },
      };

      iterator = bufferedAsyncMap([0], () => iterable, { mode });

      const next = iterator.next().then(result => {
        log.push('next resolved');
        return result;
      });

      await clock.runAllAsync();

      returnStub.should.have.been.calledOnce;
      log.should.deep.equal([]);

      release.resolve();
      const result = await next;
      await reentered;

      result.should.deep.equal({ done: true, value: undefined });
      log.should.have.length(3);
      log.indexOf('released').should.equal(0);
    });
  }

  for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
    it(`closes an iterator exactly once when a re-entered close is handed one cleanup already holds (mode: ${mode})`, async () => {
      /** @type {import('../index.js').BufferedAsyncIterableIterator<number>} */
      // eslint-disable-next-line prefer-const -- assigned after the iterable that re-enters it
      let iterator;
      const returnStub = sinon.stub().resolves({ done: true, value: undefined });

      /** @type {AsyncIterator<number>} */
      const source = {
        next: async () => ({ done: false, value: 1 }),
        'return': returnStub,
      };

      // Re-enters the close, then hands back the source iterator, which
      // that close's cleanup already holds.
      /** @type {AsyncIterable<number>} */
      const iterable = {
        [Symbol.asyncIterator] () {
          iterator.return();
          return source;
        },
      };

      iterator = bufferedAsyncMap({ [Symbol.asyncIterator]: () => source }, () => iterable, { bufferSize: 1, mode });

      const pull = iterator.next();
      await clock.runAllAsync();
      await pull;
      await iterator.return();

      returnStub.should.have.been.calledOnce;
    });
  }

  for (const mode of /** @type {const} */ (['unordered', 'eagerly-ordered'])) {
    it(`closes a shared sub-iterator exactly once when a re-entered close is handed it again (mode: ${mode})`, async () => {
      /** @type {import('../index.js').BufferedAsyncIterableIterator<number>} */
      // eslint-disable-next-line prefer-const -- assigned after the iterable that re-enters it
      let iterator;
      const returnStub = sinon.stub().resolves({ done: true, value: undefined });

      /** @type {AsyncIterator<number>} */
      const shared = {
        next: async () => ({ done: false, value: 1 }),
        'return': returnStub,
      };

      /** @type {Array<AsyncIterable<number>>} */
      const iterables = [
        { [Symbol.asyncIterator]: () => shared },
        {
          [Symbol.asyncIterator] () {
            iterator.return();
            return shared;
          },
        },
      ];

      iterator = bufferedAsyncMap([0, 1], (item) => /** @type {AsyncIterable<number>} */ (iterables[item]), { bufferSize: 2, mode });

      const pulls = collectNextOutcomes(iterator, 8);
      await clock.runAllAsync();
      await pulls;
      await iterator.return();

      returnStub.should.have.been.calledOnce;
    });
  }

  for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
    for (const closer of /** @type {const} */ (['return()', 'an undelivered abort'])) {
      it(`closes an already-running iterator handed off by a callback settling after ${closer} (mode: ${mode})`, async () => {
        let finalized = false;

        async function * running () {
          try {
            yield 'started';
            yield 'never-delivered';
          } finally {
            finalized = true;
          }
        }

        const handedOff = running();
        await handedOff.next(); // the callback has already started it

        const materialise = sinon.spy(handedOff, Symbol.asyncIterator);

        // Fans out at dispatch (callable Symbol.asyncIterator), settles late
        // to the running iterator.
        const hybrid = {
          async * [Symbol.asyncIterator] () { yield 'never-seen'; },
          /** @param {(v: unknown) => void} resolve */
          // eslint-disable-next-line unicorn/no-thenable
          then (resolve) { setTimeout(() => resolve(handedOff), 50); },
        };
        const ac = new AbortController();

        const iterator = bufferedAsyncMap(['a'], () => hybrid, { bufferSize: 1, mode, signal: ac.signal });

        await clock.tickAsync(1); // dispatched; the callback result is still pending

        if (closer === 'return()') {
          await iterator.return();
        } else {
          ac.abort(new Error('stop')); // no pull parked: the abort stays undelivered
        }

        await clock.runAllAsync();

        // Released, and without acquiring anything new to do it.
        finalized.should.equal(true);
        materialise.should.not.have.been.called;

        await iterator.return();
      });
    }
  }

  for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
    it(`closes a running iterator once when a callback hands it off again after an undelivered abort (mode: ${mode})`, async () => {
      const returnStub = sinon.stub().resolves({ done: true, value: undefined });

      // Endless, and indifferent to overlapping or post-return() steps: only
      // the return() count is under test.
      /** @type {AsyncIterator<number> & AsyncIterable<number>} */
      const shared = {
        next: async () => ({ done: false, value: 1 }),
        'return': returnStub,
        [Symbol.asyncIterator] () { return shared; },
      };

      // Item 1 fans out at dispatch and settles late, to the iterator item 0
      // already handed off.
      const hybrid = {
        async * [Symbol.asyncIterator] () { yield 'never-seen'; },
        /** @param {(v: unknown) => void} resolve */
        // eslint-disable-next-line unicorn/no-thenable
        then (resolve) { setTimeout(() => resolve(shared), 50); },
      };
      const ac = new AbortController();
      const reason = new Error('stop');

      const iterator = bufferedAsyncMap([0, 1], (item) => (item === 0 ? shared : hybrid), { bufferSize: 2, mode, signal: ac.signal });

      const first = await iterator.next(); // item 0's iterator is now live
      first.should.have.property('value', 1);

      ac.abort(reason); // no pull parked: the abort stays undelivered
      await clock.tickAsync(100); // item 1 settles to the live iterator: closed on the spot
      returnStub.should.have.been.calledOnce;

      const outcome = await iterator.next().catch(err => ({ rejectedWith: err }));
      outcome.should.deep.equal({ rejectedWith: reason });
      // Cleanup does not return() it a second time.
      returnStub.should.have.been.calledOnce;
    });
  }

  for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
    for (const closer of /** @type {const} */ (['return()', 'a delivered abort', 'a delivered fail-fast error'])) {
      it(`closes an already-running iterator a callback handed off, never pulled, on ${closer} (mode: ${mode})`, async () => {
        let finalized = false;

        async function * running () {
          try {
            yield 'started';
            yield 'never-delivered';
          } finally {
            finalized = true;
          }
        }

        const handedOff = running();
        await handedOff.next(); // the callback has already started it

        const fatal = new Error('fatal');
        const ac = new AbortController();
        // 'a' settles at once to the running iterator; 'b' keeps the buffer
        // busy (or fails) so the fan-out is never pulled.
        const iterator = bufferedAsyncMap(['a', 'b'], (item) => {
          if (item === 'a') return handedOff;
          return (async () => {
            await promisableTimeout(10);
            if (closer === 'a delivered fail-fast error') throw fatal;
            await promisableTimeout(1000);
            return 'b';
          })();
        }, { bufferSize: 2, mode, signal: ac.signal, errors: closer === 'a delivered fail-fast error' ? 'fail-fast' : 'fail-eventually' });

        await clock.tickAsync(20); // 'a' has settled, unpulled

        if (closer === 'return()') {
          await iterator.return();
        } else {
          if (closer === 'a delivered abort') ac.abort(new Error('stop'));
          const pull = iterator.next().catch(err => ({ rejectedWith: err }));
          await clock.runAllAsync();
          const outcome = await pull;
          outcome.should.have.property('rejectedWith');
        }

        await clock.runAllAsync();
        finalized.should.equal(true);
      });
    }
  }

  for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
    it(`awaits every late close before return() resolves, also one that starts while another is pending (mode: ${mode})`, async () => {
      /** @type {string[]} */
      const events = [];

      /**
       * A running iterator whose return() takes `delay` to release.
       *
       * @param {string} name
       * @returns {AsyncIterableIterator<string>}
       */
      const slowToClose = (name) => ({
        [Symbol.asyncIterator] () { return this; },
        next: async () => ({ done: false, value: name }),
        'return': async () => {
          await promisableTimeout(100);
          events.push(`${name} released`);
          return { done: true, value: undefined };
        },
      });

      /**
       * Fans out at dispatch and settles to `target` after `delay`.
       *
       * @param {unknown} target
       * @param {number} delay
       * @returns {AsyncIterable<string>}
       */
      const settlesLateTo = (target, delay) => /** @type {AsyncIterable<string>} */ (/** @type {unknown} */ ({
        async * [Symbol.asyncIterator] () { yield 'never-seen'; },
        /** @param {(v: unknown) => void} resolve */
        // eslint-disable-next-line unicorn/no-thenable
        then (resolve) { setTimeout(() => resolve(target), delay); },
      }));

      let pulls = 0;
      /** @type {AsyncIterableIterator<number>} */
      const source = {
        [Symbol.asyncIterator] () { return this; },
        next: async () => (pulls < 2 ? { done: false, value: pulls++ } : { done: true, value: undefined }),
        'return': async () => {
          await promisableTimeout(20);
          events.push('source released');
          return { done: true, value: undefined };
        },
      };

      // Item 0 settles at t=10, while the source's return() is pending; item
      // 1 at t=50, while item 0's close is.
      const iterator = bufferedAsyncMap(source, (item) => settlesLateTo(slowToClose(`item ${item}`), item === 0 ? 10 : 50), { bufferSize: 2, mode });
      await clock.tickAsync(0);

      const closing = (async () => {
        await iterator.return();
        events.push('return() resolved');
      })();
      await clock.runAllAsync();
      await closing;

      events.should.deep.equal(['source released', 'item 0 released', 'item 1 released', 'return() resolved']);
    });
  }

  for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
    for (const closer of /** @type {const} */ (['an abort', 'return()'])) {
      it(`acquires nothing from a callback result whose Symbol.asyncIterator getter triggers ${closer} (mode: ${mode})`, async () => {
        const ac = new AbortController();
        const reason = new Error('stop');
        const acquired = sinon.stub().resolves({ done: true, value: undefined });
        const factory = sinon.stub().returns({
          next: async () => ({ done: false, value: 'never-delivered' }),
          'return': acquired,
        });
        const handedOff = sinon.stub().resolves({ done: true, value: undefined });

        /** @type {{ close?: () => unknown }} */
        const stream = {};
        let reads = 0;
        // Itself a running iterator, and an async iterable whose getter, on
        // the read that materializes it (the second: the first is the
        // dispatch-time fan-out check), closes or aborts the stream.
        const result = {
          next: async () => ({ done: false, value: 'never-delivered' }),
          'return': handedOff,
          get [Symbol.asyncIterator] () {
            reads += 1;
            if (reads === 2) {
              if (closer === 'an abort') {
                ac.abort(reason);
              } else {
                stream.close?.();
              }
            }
            return factory;
          },
        };

        const iterator = bufferedAsyncMap(['a'], () => result, { bufferSize: 1, mode, signal: ac.signal });
        stream.close = () => iterator.return();

        const outcome = await iterator.next().catch(err => ({ rejectedWith: err }));
        await clock.runAllAsync();

        reads.should.equal(2);
        outcome.should.deep.equal(closer === 'an abort' ? { rejectedWith: reason } : { done: true, value: undefined });
        // Nothing is acquired once the stream is closing, and the handed-off
        // iterator is closed as on the other late hand-off paths.
        factory.should.not.have.been.called;
        acquired.should.not.have.been.called;
        handedOff.should.have.been.calledOnce;
      });

      it(`delivers nothing as data when a Symbol.asyncIterator getter triggers ${closer} and then returns a non-callable (mode: ${mode})`, async () => {
        const ac = new AbortController();
        const reason = new Error('stop');

        /** @type {{ close?: () => unknown }} */
        const stream = {};
        let reads = 0;
        // A fan-out at dispatch time (the first read), plain data on the
        // materializing read — which also closes or aborts the stream. Typed
        // loosely: the shape a getter flips is exactly what the types forbid.
        /** @type {any} */
        const result = {
          get [Symbol.asyncIterator] () {
            reads += 1;
            if (reads === 1) return () => ({ next: async () => ({ done: true, value: undefined }) });
            if (closer === 'an abort') {
              ac.abort(reason);
            } else {
              stream.close?.();
            }
            return 42;
          },
        };

        const iterator = bufferedAsyncMap(['a'], () => result, { bufferSize: 1, mode, signal: ac.signal });
        stream.close = () => iterator.return();

        const outcomes = [];
        for (let i = 0; i < 2; i++) {
          outcomes.push(await iterator.next().catch(err => ({ rejectedWith: err })));
        }
        await clock.runAllAsync();

        reads.should.equal(2);
        outcomes.should.deep.equal([
          closer === 'an abort' ? { rejectedWith: reason } : { done: true, value: undefined },
          { done: true, value: undefined },
        ]);
      });
    }
  }

  // The error policy does not change this mechanism (one kill signature
  // across it): one cell per mode, the policies spread (suite audit R9).
  /** @type {Array<{ errors: 'fail-eventually' | 'fail-fast', mode: 'unordered' | 'ordered' | 'eagerly-ordered' }>} */
  const methodThrowsCells = [
    { errors: 'fail-eventually', mode: 'unordered' },
    { errors: 'fail-fast', mode: 'ordered' },
    { errors: 'fail-eventually', mode: 'eagerly-ordered' },
  ];
  for (const { errors, mode } of methodThrowsCells) {
    it(`closes a running iterator a callback handed off whose Symbol.asyncIterator method throws (mode: ${mode}, errors: ${errors})`, async () => {
      let finalized = false;

      async function * running () {
        try {
          yield 'started';
          yield 'never-delivered';
        } finally {
          finalized = true;
        }
      }

      const handedOff = running();
      await handedOff.next(); // the callback has already started it

      const boom = new Error('boom');
      // An own method shadowing the generator prototype's: still callable,
      // so the result fans out, but opening it throws.
      Object.defineProperty(handedOff, Symbol.asyncIterator, {
        value: () => { throw boom; },
      });

      const iterator = bufferedAsyncMap(['a', 'b'], (item) => (item === 'a' ? handedOff : item), { bufferSize: 2, mode, errors });

      const flow = (async () => {
        /** @type {unknown[]} */
        const values = [];
        try {
          for await (const value of iterator) values.push(value);
        } catch (err) {
          return { values, rejectedWith: err };
        }
        return { values };
      })();
      await clock.runAllAsync();
      const outcome = await flow;

      outcome.should.have.property('rejectedWith', boom);
      // The malformed fan-out is surfaced, and the iterator it came from,
      // never materialized, is still closed: its finally ran.
      finalized.should.equal(true);
    });
  }

  for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
    it(`closes a running iterator a callback handed off whose Symbol.asyncIterator method closes the stream, then throws (mode: ${mode})`, async () => {
      let finalized = false;

      async function * running () {
        try {
          yield 'started';
          yield 'never-delivered';
        } finally {
          finalized = true;
        }
      }

      const handedOff = running();
      await handedOff.next(); // the callback has already started it

      /** @type {{ close?: () => unknown }} */
      const stream = {};
      Object.defineProperty(handedOff, Symbol.asyncIterator, {
        value: () => {
          stream.close?.();
          throw new Error('boom');
        },
      });

      const iterator = bufferedAsyncMap(['a'], () => handedOff, { bufferSize: 1, mode });
      stream.close = () => iterator.return();

      const outcome = await iterator.next().catch(err => ({ rejectedWith: err }));
      await clock.runAllAsync();

      // The close inside the member call wins, so the error is swallowed,
      // and cleanup, already run by then, still closed the result.
      outcome.should.deep.equal({ done: true, value: undefined });
      finalized.should.equal(true);
    });
  }

  // As above: one cell per mode, the policies spread (suite audit R9).
  /** @type {Array<{ errors: 'fail-eventually' | 'fail-fast' | 'fail-in-order', mode: 'unordered' | 'ordered' | 'eagerly-ordered' }>} */
  const getterThrowsCells = [
    { errors: 'fail-eventually', mode: 'unordered' },
    { errors: 'fail-in-order', mode: 'ordered' },
    { errors: 'fail-fast', mode: 'eagerly-ordered' },
  ];
  for (const { errors, mode } of getterThrowsCells) {
    it(`closes a running iterator a callback handed off whose Symbol.asyncIterator getter throws on its first read (mode: ${mode}, errors: ${errors})`, async () => {
      const boom = new Error('boom');
      const { handedOff, state } = await runningWithThrowingGetter(boom);

      const iterator = bufferedAsyncMap(['a', 'b'], (item) => (item === 'a' ? handedOff : item), /** @type {import('../index.js').BufferedAsyncMapOptions} */ ({ bufferSize: 2, mode, errors }));

      const flow = (async () => {
        /** @type {unknown[]} */
        const values = [];
        try {
          for await (const value of iterator) values.push(value);
        } catch (err) {
          return { values, rejectedWith: err };
        }
        return { values };
      })();
      await clock.runAllAsync();
      const outcome = await flow;

      // Classifying the result is a callback error, surfaced as such; the
      // running iterator it was is still closed, exactly once.
      outcome.should.have.property('rejectedWith', boom);
      state.returnCalls.should.equal(1);
      state.finalized.should.equal(true);
    });
  }

  for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
    it(`closes a running iterator a callback handed off whose Symbol.asyncIterator getter closes the stream, then throws on its first read (mode: ${mode})`, async () => {
      /** @type {{ close?: () => unknown }} */
      const stream = {};
      const { handedOff, state } = await runningWithThrowingGetter(new Error('boom'), () => { stream.close?.(); });

      const iterator = bufferedAsyncMap(['a'], () => handedOff, { bufferSize: 1, mode });
      stream.close = () => iterator.return();

      const outcome = await iterator.next().catch(err => ({ rejectedWith: err }));
      await clock.runAllAsync();

      // The close inside the getter wins, so the error is swallowed, and the
      // result is closed although cleanup had already run by then.
      outcome.should.deep.equal({ done: true, value: undefined });
      state.returnCalls.should.equal(1);
      state.finalized.should.equal(true);
    });
  }

  for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
    for (const closer of /** @type {const} */ (['none (drained)', 'return()'])) {
      it(`hands a materialized callback iterator over to the stream, closed at most once (mode: ${mode}, closer: ${closer})`, async () => {
        const returnSpy = sinon.spy(async () => ({ done: true, value: undefined }));
        let steps = 0;

        // Its own iterator: materializing it yields the same object, so a
        // close of the tracked result and a close of the sub-iterator would
        // both land on this return().
        const handedOff = {
          [Symbol.asyncIterator] () { return this; },
          next: async () => (steps < 2 ? { done: false, value: `step${steps++}` } : { done: true, value: undefined }),
          'return': returnSpy,
        };

        const iterator = bufferedAsyncMap(['a'], () => handedOff, { bufferSize: 1, mode });

        if (closer === 'return()') {
          const first = await iterator.next();
          first.should.have.property('value', 'step0');
          await iterator.return();
          await clock.runAllAsync();
          returnSpy.should.have.been.calledOnce;
        } else {
          /** @type {unknown[]} */
          const values = [];
          for await (const value of iterator) values.push(value);
          await clock.runAllAsync();
          values.should.deep.equal(['step0', 'step1']);
          // Exhausted, as under for-await: no return() at all.
          returnSpy.should.not.have.been.called;
        }
      });
    }
  }

  describe('unordered: chained sub-iterator steps after close', () => {
    it('never calls next() on a sub-iterator after its return(), even for steps queued behind a pending one', async () => {
      /** @type {string[]} */
      const log = [];
      /** @type {Array<() => void>} */
      const gates = [];
      let page = 0;
      // A close that takes a while (say, a connection teardown): the steps
      // still pending settle while it runs.
      /** @type {PromiseWithResolvers<void>} */
      const returnGate = Promise.withResolvers();
      /** @type {AsyncIterableIterator<number>} */
      const paginator = {
        [Symbol.asyncIterator] () { return paginator; },
        next () {
          log.push('next');
          const value = page++;
          return new Promise(resolve => {
            gates.push(() => resolve({ done: false, value }));
          });
        },
        async return () {
          log.push('return');
          await returnGate.promise;
          return { done: true, value: undefined };
        },
      };

      // One item fanning out; the free buffer slots queue further steps of
      // the same sub-iterator behind its pending one.
      const mapped = bufferedAsyncMap([0], () => paginator, { bufferSize: 4 });
      const parked = mapped.next();
      await clock.tickAsync(0);
      log.should.deep.equal(['next'], 'one step in flight, the rest chained behind it');

      const closing = mapped.return();
      await clock.tickAsync(0);
      log.should.deep.equal(['next', 'return']);
      // Release every step while the close is still running, including any
      // started late.
      for (let round = 0; round < 4; round++) {
        for (const release of gates.splice(0)) release();
        await clock.tickAsync(0);
      }
      returnGate.resolve();
      await closing;

      const parkedResult = await parked;
      parkedResult.should.deep.equal({ done: true, value: undefined });
      log.should.deep.equal(['next', 'return']);
    });
  });
});
