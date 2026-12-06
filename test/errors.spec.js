import chai from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';

import {
  bufferedAsyncMap,
} from '../index.js';
import {
  fromArray,
  sourceThatThrows,
} from './utils.js';

chai.use(chaiAsPromised);
chai.should();

describe('bufferedAsyncMap() errors', () => {
  /** @type {import('sinon').SinonFakeTimers} */
  let clock;

  beforeEach(() => {
    clock = sinon.useFakeTimers();
  });

  afterEach(() => {
    sinon.restore();
  });

  it('should reject with the original error (identity preserved) when exactly one error is captured', async () => {
    const rejectionError = new Error('Single error');
    const callback = sinon.stub()
      .returnsArg(0)
      .onSecondCall().rejects(rejectionError);

    const promised = (async () => {
      // eslint-disable-next-line no-unused-vars
      for await (const _ of bufferedAsyncMap(fromArray([0, 1, 2]), callback)) {
        // drain
      }
    })();
    // Handled now, asserted below: it rejects while the clock runs.
    // eslint-disable-next-line promise/prefer-await-to-then -- attached before the rejection, awaited below
    promised.catch(() => {});

    await clock.runAllAsync();
    await promised.should.be.rejectedWith(rejectionError);
  });

  it('should reject with AggregateError containing all errors when 2+ errors are captured', async () => {
    const errA = new Error('Error A');
    const errB = new Error('Error B');
    const callback = sinon.stub()
      .returnsArg(0)
      .onCall(0).rejects(errA)
      .onCall(1).rejects(errB);

    /** @type {Error | undefined} */
    let caught;
    const flow = (async () => {
      try {
        // eslint-disable-next-line no-unused-vars
        for await (const _ of bufferedAsyncMap(fromArray([0, 1, 2]), callback, { bufferSize: 3 })) {
          // drain
        }
      } catch (err) {
        caught = /** @type {Error} */ (err);
      }
    })();

    await clock.runAllAsync();
    await flow;

    chai.expect(caught).to.be.instanceOf(AggregateError);
    /** @type {AggregateError} */ (caught).errors.should.deep.equal([errA, errB]);
  });

  it('should include both source and callback errors in the AggregateError', async () => {
    const sourceError = new Error('Source error');
    const callbackError = new Error('Callback error');
    const callback = sinon.stub()
      .returnsArg(0)
      .onCall(0).rejects(callbackError);

    /** @type {Error | undefined} */
    let caught;
    const flow = (async () => {
      try {
        // eslint-disable-next-line no-unused-vars
        for await (const _ of bufferedAsyncMap(sourceThatThrows(sourceError), callback, { bufferSize: 3 })) {
          // drain
        }
      } catch (err) {
        caught = /** @type {Error} */ (err);
      }
    })();

    await clock.runAllAsync();
    await flow;

    chai.expect(caught).to.be.instanceOf(AggregateError);
    const { errors } = /** @type {AggregateError} */ (caught);
    errors.should.include(sourceError);
    errors.should.include(callbackError);
  });

  it('should resolve cleanly when no errors are captured (no regression)', async () => {
    /** @type {number[]} */
    const result = [];

    const promised = (async () => {
      for await (const v of bufferedAsyncMap(fromArray([0, 1, 2]), async (item) => item * 2)) {
        result.push(v);
      }
    })();

    await clock.runAllAsync();
    await promised;

    result.should.have.members([0, 2, 4]);
  });

  it('should not retract values delivered before the throw', async () => {
    const rejectionError = new Error('Late error');
    const callback = sinon.stub()
      .returnsArg(0)
      .onCall(2).rejects(rejectionError);

    /** @type {number[]} */
    const delivered = [];
    /** @type {Error | undefined} */
    let caught;

    const flow = (async () => {
      try {
        for await (const v of bufferedAsyncMap(fromArray([0, 1, 2]), callback, { bufferSize: 1 })) {
          delivered.push(v);
        }
      } catch (err) {
        caught = /** @type {Error} */ (err);
      }
    })();

    await clock.runAllAsync();
    await flow;

    delivered.should.deep.equal([0, 1]);
    chai.expect(caught).to.equal(rejectionError);
  });

  it('should not step a callback-returned iterator again once an error is captured (unordered)', async () => {
    // Item 0 fans out to a hand-written iterator whose first step is held;
    // item 1 rejects meanwhile. The free buffer slots queued further steps
    // of the iterator behind the held one: once the error is captured they
    // must resolve without a call, as the ordered and eager modes already do.
    const failure = new Error('item 1 failed');
    /** @type {PromiseWithResolvers<void>} */
    const gate = Promise.withResolvers();
    /** @type {PromiseWithResolvers<never>} */
    const fail = Promise.withResolvers();
    let phase = 'before';
    /** @type {string[]} */
    const log = [];
    let calls = 0;
    /** @type {AsyncIterableIterator<string>} */
    const iterator = {
      [Symbol.asyncIterator] () { return iterator; },
      async next () {
        const n = calls++;
        log.push(`next#${n} ${phase}`);
        if (n === 0) await gate.promise;
        return n < 5 ? { done: false, value: `g${n}` } : { done: true, value: undefined };
      },
      async return () {
        log.push(`return ${phase}`);
        return { done: true, value: undefined };
      },
    };

    /** @type {string[]} */
    const delivered = [];
    /** @type {unknown} */
    let caught;

    const flow = (async () => {
      try {
        for await (const v of bufferedAsyncMap([0, 1], (item) => item === 0 ? iterator : fail.promise, { bufferSize: 4 })) {
          delivered.push(v);
        }
      } catch (err) {
        caught = err;
      }
    })();

    await clock.tickAsync(0);
    fail.reject(failure);
    // The parked consumer takes the settled error slot: captured.
    await clock.tickAsync(0);
    phase = 'after';
    gate.resolve();
    await clock.runAllAsync();
    await flow;

    // The step already in flight drains; nothing new is started.
    delivered.should.deep.equal(['g0']);
    chai.expect(caught).to.equal(failure);
    log.should.deep.equal(['next#0 before', 'return after']);
  });
});
