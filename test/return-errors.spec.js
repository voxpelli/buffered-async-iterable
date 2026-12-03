/* eslint-disable promise/prefer-await-to-then */

import chai from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import {
  bufferedAsyncMap,
  mergeIterables,
} from '../index.js';

chai.use(chaiAsPromised);
chai.use(sinonChai);

chai.should();

const MODES = /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered']);
const ORDERED_MODES = /** @type {const} */ (['ordered', 'eagerly-ordered']);

/**
 * A plain close surfaces a `return()` error the way a native for-await
 * `break` does (ECMA-262 AsyncIteratorClose under ForIn/OfBodyEvaluation):
 * the first plain closer rejects with the first error in close order, unless
 * something else (an abort, a committed or captured error, a throw) is being
 * delivered. These specs pin that per mode, row by row.
 */

/**
 * @template T
 * @param {Promise<T>} promise
 * @returns {Promise<{ value: T } | { rejectedWith: unknown }>}
 */
const outcomeOf = (promise) => promise.then(value => ({ value }), err => ({ rejectedWith: err }));

/** @returns {Promise<void>} */
const flushMacrotask = () => new Promise(resolve => { setImmediate(resolve); });

/**
 * A never-ending hand-written source whose `return()` is a sinon stub.
 *
 * @param {{ returnBehaviour?: 'reject' | 'resolve' | 'nonObject' | 'undefined', error?: Error, count?: number, hangAfter?: number }} [options]
 * @returns {{ error: Error, iterable: AsyncIterable<number>, returnStub: import('sinon').SinonStub }}
 */
function source ({ count = Number.POSITIVE_INFINITY, error = new Error('source return() failed'), hangAfter = Number.POSITIVE_INFINITY, returnBehaviour = 'reject' } = {}) {
  let i = 0;
  const returnStub = sinon.stub().callsFake(async () => {
    switch (returnBehaviour) {
      case 'reject': throw error;
      case 'nonObject': return 42;
      case 'undefined': return;
      default: return { done: true, value: undefined };
    }
  });
  /** @type {AsyncIterator<number>} */
  const iterator = {
    next: async () => {
      if (i >= hangAfter) return new Promise(() => {});
      return i < count ? { done: false, value: i++ } : { done: true, value: undefined };
    },
    'return': returnStub,
  };
  /** @type {AsyncIterable<number>} */
  const iterable = { [Symbol.asyncIterator]: () => iterator };
  return { iterable, returnStub, error };
}

/**
 * A callback-returned iterator (it is its own iterable) yielding `${tag}${n}`
 * forever, whose `return()` rejects with its own error.
 *
 * @param {string} tag
 * @returns {{ error: Error, iterator: AsyncIterableIterator<string>, returnStub: import('sinon').SinonStub }}
 */
function innerIterator (tag) {
  let n = 0;
  const error = new Error(`${tag} return() failed`);
  const returnStub = sinon.stub().rejects(error);
  /** @type {AsyncIterableIterator<string>} */
  const iterator = {
    next: async () => ({ done: false, value: `${tag}${n++}` }),
    'return': returnStub,
    [Symbol.asyncIterator]: () => iterator,
  };
  return { iterator, returnStub, error };
}

/**
 * @param {AsyncIterable<unknown>} iterable
 * @param {number} [count]
 * @returns {Promise<unknown[]>}
 */
const breakAfter = async (iterable, count = 1) => {
  /** @type {unknown[]} */
  const seen = [];
  for await (const value of iterable) {
    seen.push(value);
    if (seen.length >= count) break;
  }
  return seen;
};

/**
 * Collects unhandled rejections for the duration of `fn`, plus one real
 * macrotask after it, so a stray rejection lands in this test.
 *
 * @param {() => Promise<void>} fn
 * @returns {Promise<unknown[]>}
 */
const captureUnhandled = async (fn) => {
  /** @type {unknown[]} */
  const unhandled = [];
  /** @param {unknown} reason */
  const listener = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', listener);
  try {
    await fn();
    await flushMacrotask();
    await flushMacrotask();
  } finally {
    process.off('unhandledRejection', listener);
  }
  return unhandled;
};

describe('bufferedAsyncMap() return() errors on close', () => {
  for (const mode of MODES) {
    describe(`mode: '${mode}'`, () => {
      describe('a plain first close surfaces the return() error', () => {
        it('should reject a for-await break with the source return() error', async () => {
          const { error, iterable, returnStub } = source();
          const outcome = await outcomeOf(breakAfter(bufferedAsyncMap(iterable, async x => x, { mode })));
          chai.expect(outcome).to.have.property('rejectedWith', error);
          returnStub.should.have.been.calledOnce;
        });

        it('should reject it.return(), then resolve a second return() and later next() calls done', async () => {
          const { error, iterable, returnStub } = source();
          const it = bufferedAsyncMap(iterable, async x => x, { mode });
          await it.next();
          const first = outcomeOf(it.return('R1'));
          const second = outcomeOf(it.return('R2'));
          const later = outcomeOf(it.next());
          chai.expect(await first).to.have.property('rejectedWith', error);
          chai.expect(await second).to.deep.equal({ value: { done: true, value: 'R2' } });
          chai.expect(await later).to.deep.equal({ value: { done: true, value: undefined } });
          await it.next().should.eventually.deep.equal({ done: true, value: undefined });
          returnStub.should.have.been.calledOnce;
        });

        it('should reject [Symbol.asyncDispose](), and resolve a second dispose', async () => {
          const { error, iterable, returnStub } = source();
          const it = bufferedAsyncMap(iterable, async x => x, { mode });
          await it.next();
          const first = outcomeOf(it[Symbol.asyncDispose]());
          const second = outcomeOf(it[Symbol.asyncDispose]());
          chai.expect(await first).to.have.property('rejectedWith', error);
          chai.expect(await second).to.deep.equal({ value: undefined });
          returnStub.should.have.been.calledOnce;
        });

        it('should resolve a parked next() done when a close rejects', async () => {
          const { error, iterable } = source({ hangAfter: 1 });
          const it = bufferedAsyncMap(iterable, async x => x, { mode });
          await it.next().should.eventually.have.property('value', 0);
          const parked = outcomeOf(it.next());
          await flushMacrotask();
          chai.expect(await outcomeOf(it.return())).to.have.property('rejectedWith', error);
          chai.expect(await parked).to.deep.equal({ value: { done: true, value: undefined } });
        });

        it('should reject with a TypeError when return() resolves to a non-object', async () => {
          const { iterable, returnStub } = source({ returnBehaviour: 'nonObject' });
          const outcome = await outcomeOf(breakAfter(bufferedAsyncMap(iterable, async x => x, { mode })));
          chai.expect(outcome).to.have.property('rejectedWith').that.is.instanceOf(TypeError);
          returnStub.should.have.been.calledOnce;
        });

        it('should reject with a TypeError when a hand-written return() answers undefined', async () => {
          const { iterable } = source({ returnBehaviour: 'undefined' });
          const it = bufferedAsyncMap(iterable, async x => x, { mode });
          await it.next();
          const outcome = await outcomeOf(it.return());
          chai.expect(outcome).to.have.property('rejectedWith').that.is.instanceOf(TypeError);
        });

        it('should resolve a break over a source with no return() at all', async () => {
          /** @type {AsyncIterator<number>} */
          const iterator = { next: async () => ({ done: false, value: 1 }) };
          await breakAfter(bufferedAsyncMap({ [Symbol.asyncIterator]: () => iterator }, async x => x, { mode }))
            .should.eventually.deep.equal([1]);
        });

        it('should surface the first error in close order: callback-returned iterators newest first, the source last', async () => {
          const { iterable, returnStub: sourceReturn } = source();
          const inner = [innerIterator('I0'), innerIterator('I1')];
          // A plain (non-async) callback: an iterator it returns fans out.
          const it = bufferedAsyncMap(iterable, (x) => inner[x]?.iterator ?? `v${x}`, { mode, bufferSize: 2 });
          /** @type {Set<string>} */
          const tags = new Set();
          // Pull until each inner iterator has delivered (ordered: the head
          // generator alone delivers, forever).
          for (let pulls = 0; pulls < 20; pulls++) {
            const { value } = await it.next();
            tags.add(String(value).slice(0, 2));
            if (tags.has('I0') && (mode === 'ordered' || tags.has('I1'))) break;
          }
          const outcome = await outcomeOf(it.return());
          // Ordered: the second fan-out was never consumed, so its close
          // is a handed-off one and stays swallowed; the head is newest.
          const expected = mode === 'ordered' ? inner[0]?.error : inner[1]?.error;
          chai.expect(outcome).to.have.property('rejectedWith', expected);
          // Every iterator is still closed, each exactly once.
          sourceReturn.should.have.been.calledOnce;
          inner[0]?.returnStub.should.have.been.calledOnce;
          inner[1]?.returnStub.should.have.been.calledOnce;
        });

        it('should surface a sync input return() error', async () => {
          const error = new Error('sync return() failed');
          const returnStub = sinon.stub().throws(error);
          /** @type {Iterable<number>} */
          const syncIterable = {
            [Symbol.iterator]: () => {
              let i = 0;
              return { next: () => ({ done: false, value: i++ }), 'return': returnStub };
            },
          };
          const outcome = await outcomeOf(breakAfter(bufferedAsyncMap(syncIterable, async x => x, { mode })));
          chai.expect(outcome).to.have.property('rejectedWith', error);
          returnStub.should.have.been.calledOnce;
        });

        it('should surface a mergeIterables input return() error', async () => {
          const failing = source({ error: new Error('A return() failed') });
          const healthy = source({ returnBehaviour: 'resolve' });
          const outcome = await outcomeOf(breakAfter(mergeIterables([failing.iterable, healthy.iterable], { mode }), 3));
          chai.expect(outcome).to.have.property('rejectedWith', failing.error);
          failing.returnStub.should.have.been.calledOnce;
        });

        it('should surface while a fail-eventually error has settled but has not been reached', async () => {
          const { error, iterable } = source();
          const it = bufferedAsyncMap(iterable, async (x) => {
            if (x === 1) throw new Error('callback failed');
            return x;
          }, { mode, bufferSize: 3 });
          await it.next().should.eventually.have.property('value', 0);
          await flushMacrotask();
          chai.expect(await outcomeOf(it.return())).to.have.property('rejectedWith', error);
        });

        it('should reject a return() from another task while a loop is parked, and end the loop quietly', async () => {
          const { error, iterable } = source({ hangAfter: 2 });
          const it = bufferedAsyncMap(iterable, async x => x, { mode });
          const loop = outcomeOf((async () => {
            // eslint-disable-next-line no-unused-vars
            for await (const _ of it) { /* consume */ }
          })());
          await flushMacrotask();
          chai.expect(await outcomeOf(it.return())).to.have.property('rejectedWith', error);
          chai.expect(await loop).to.deep.equal({ value: undefined });
        });
      });

      describe('a pending completion wins', () => {
        it('should reject it.throw(T) with T, dropping the return() error', async () => {
          const { iterable, returnStub } = source();
          const it = bufferedAsyncMap(iterable, async x => x, { mode });
          await it.next();
          const thrown = new Error('T');
          chai.expect(await outcomeOf(it.throw(thrown))).to.have.property('rejectedWith', thrown);
          returnStub.should.have.been.calledOnce;
        });

        it('should reject with the loop body error, dropping the return() error', async () => {
          const { iterable, returnStub } = source();
          const bodyError = new Error('body');
          const outcome = await outcomeOf((async () => {
            // eslint-disable-next-line no-unreachable-loop, no-unused-vars
            for await (const _ of bufferedAsyncMap(iterable, async x => x, { mode })) {
              throw bodyError;
            }
          })());
          chai.expect(outcome).to.have.property('rejectedWith', bodyError);
          returnStub.should.have.been.calledOnce;
        });

        it('should reject return(rejectingThenable) with the thenable reason', async () => {
          const { iterable, returnStub } = source();
          const it = bufferedAsyncMap(iterable, async x => x, { mode });
          await it.next();
          const reason = new Error('thenable');
          chai.expect(await outcomeOf(it.return(Promise.reject(reason)))).to.have.property('rejectedWith', reason);
          returnStub.should.have.been.calledOnce;
        });

        it('should reject return(slowThenable) with the cleanup error, with no unhandled rejection meanwhile', async () => {
          const { error, iterable } = source();
          const it = bufferedAsyncMap(iterable, async x => x, { mode });
          await it.next();
          /** @type {unknown} */
          let outcome;
          const unhandled = await captureUnhandled(async () => {
            // Settles a macrotask after the cleanup rejection.
            const slow = new Promise(resolve => { setImmediate(() => setImmediate(() => resolve('late'))); });
            outcome = await outcomeOf(it.return(slow));
          });
          unhandled.should.deep.equal([]);
          chai.expect(outcome).to.have.property('rejectedWith', error);
        });

        it('should reject return(slowRejectingThenable) with its reason, with no unhandled rejection meanwhile', async () => {
          const { iterable } = source();
          const it = bufferedAsyncMap(iterable, async x => x, { mode });
          await it.next();
          const reason = new Error('slow thenable');
          /** @type {unknown} */
          let outcome;
          const unhandled = await captureUnhandled(async () => {
            const slow = new Promise((_resolve, reject) => { setImmediate(() => setImmediate(() => reject(reason))); });
            outcome = await outcomeOf(it.return(slow));
          });
          unhandled.should.deep.equal([]);
          chai.expect(outcome).to.have.property('rejectedWith', reason);
        });
      });

      describe('stays swallowed', () => {
        it('should resolve return() while an external abort is pending', async () => {
          const { iterable, returnStub } = source();
          const ac = new AbortController();
          const it = bufferedAsyncMap(iterable, async x => x, { mode, signal: ac.signal });
          await it.next();
          ac.abort(new Error('abort'));
          chai.expect(await outcomeOf(it.return())).to.deep.equal({ value: { done: true, value: undefined } });
          returnStub.should.have.been.calledOnce;
        });

        it('should resolve return() over a pre-aborted signal', async () => {
          const { iterable } = source();
          const ac = new AbortController();
          ac.abort(new Error('abort'));
          const it = bufferedAsyncMap(iterable, async x => x, { mode, signal: ac.signal });
          chai.expect(await outcomeOf(it.return())).to.deep.equal({ value: { done: true, value: undefined } });
        });

        it('should reject a parked next() with the abort reason, not the return() error, then resolve return()', async () => {
          const { iterable, returnStub } = source({ hangAfter: 1 });
          const ac = new AbortController();
          const it = bufferedAsyncMap(iterable, async x => x, { mode, signal: ac.signal });
          await it.next();
          const parked = outcomeOf(it.next());
          await flushMacrotask();
          const reason = new Error('abort');
          ac.abort(reason);
          chai.expect(await parked).to.have.property('rejectedWith', reason);
          chai.expect(await outcomeOf(it.return())).to.deep.equal({ value: { done: true, value: undefined } });
          returnStub.should.have.been.calledOnce;
        });

        it('should not crash when a listener registered on the external signal before construction calls it.return()', async () => {
          const { iterable, returnStub } = source();
          const ac = new AbortController();
          /** @type {{ it?: import('../index.js').BufferedAsyncIterableIterator<number> }} */
          const ref = {};
          // Registered first, so it runs before the library's own listener
          // has recorded the abort: only signal.aborted marks the close.
          ac.signal.addEventListener('abort', () => { ref.it?.return(); });
          ref.it = bufferedAsyncMap(iterable, async x => x, { mode, signal: ac.signal });
          const iterator = ref.it;
          /** @type {unknown} */
          let loop;
          const unhandled = await captureUnhandled(async () => {
            loop = await outcomeOf((async () => {
              for await (const value of iterator) {
                if (value === 1) ac.abort(new Error('abort'));
              }
            })());
          });
          unhandled.should.deep.equal([]);
          chai.expect(loop).to.have.property('value');
          returnStub.should.have.been.calledOnce;
        });

        it('should reject the next() with the fail-fast error, not the return() error', async () => {
          const { iterable, returnStub } = source();
          const failure = new Error('callback failed');
          const it = bufferedAsyncMap(iterable, async (x) => {
            if (x === 1) throw failure;
            return x;
          }, { mode, errors: 'fail-fast', bufferSize: 3 });
          /** @type {unknown} */
          let outcome;
          for (let pulls = 0; pulls < 5; pulls++) {
            outcome = await outcomeOf(it.next());
            if ('rejectedWith' in /** @type {object} */ (outcome)) break;
          }
          chai.expect(outcome).to.have.property('rejectedWith', failure);
          chai.expect(await outcomeOf(it.return())).to.deep.equal({ value: { done: true, value: undefined } });
          returnStub.should.have.been.calledOnce;
        });

        it('should resolve return() after a fail-fast commit that no next() has taken', async () => {
          const { iterable, returnStub } = source();
          const it = bufferedAsyncMap(iterable, async (x) => {
            if (x === 1) {
              // Commits after the first value has been delivered.
              await flushMacrotask();
              throw new Error('callback failed');
            }
            return x;
          }, { mode, errors: 'fail-fast', bufferSize: 3 });
          await it.next().should.eventually.have.property('value', 0);
          await flushMacrotask();
          await flushMacrotask();
          chai.expect(await outcomeOf(it.return())).to.deep.equal({ value: { done: true, value: undefined } });
          await it.next().should.eventually.deep.equal({ done: true, value: undefined });
          returnStub.should.have.been.calledOnce;
        });

        it('should resolve return() after a fail-eventually capture', async () => {
          const { iterable, returnStub } = source();
          const it = bufferedAsyncMap(iterable, async (x) => {
            if (x === 0) throw new Error('callback failed');
            return x;
          }, { mode, bufferSize: 3 });
          // The first next() reaches (captures) the failure and keeps
          // draining to the next value.
          await it.next().should.eventually.not.have.property('done', true);
          chai.expect(await outcomeOf(it.return())).to.deep.equal({ value: { done: true, value: undefined } });
          returnStub.should.have.been.calledOnce;
        });

        it('should reject the drain with the captured error, not the return() error of the source it closes', async () => {
          const { iterable, returnStub } = source();
          const failure = new Error('callback failed');
          // Endless source: after the capture nothing more is pulled, the
          // buffer empties, and the drain's own cleanup closes the source,
          // whose return() rejects while the captured error is delivered.
          const outcome = await outcomeOf((async () => {
            // eslint-disable-next-line no-unused-vars
            for await (const _ of bufferedAsyncMap(iterable, async (x) => {
              if (x === 0) throw failure;
              return x;
            }, { mode, bufferSize: 3 })) { /* consume */ }
          })());
          chai.expect(outcome).to.have.property('rejectedWith', failure);
          returnStub.should.have.been.calledOnce;
        });

        it('should resolve a close cut short by cleanupTimeout, and leave no unhandled rejection', async () => {
          const error = new Error('slow return() failed');
          let i = 0;
          /** @type {AsyncIterator<number>} */
          const iterator = {
            next: async () => ({ done: false, value: i++ }),
            'return': () => new Promise((_resolve, reject) => { setTimeout(() => reject(error), 50); }),
          };
          const it = bufferedAsyncMap({ [Symbol.asyncIterator]: () => iterator }, async x => x, { mode, cleanupTimeout: 5 });
          await it.next();
          /** @type {unknown} */
          let outcome;
          const unhandled = await captureUnhandled(async () => {
            outcome = await outcomeOf(it.return());
            await new Promise(resolve => { setTimeout(resolve, 80); });
          });
          unhandled.should.deep.equal([]);
          (outcome ?? {}).should.deep.equal({ value: { done: true, value: undefined } });
        });

        it('should resolve a close whose return() error came in before cleanupTimeout cut the late closes short', async () => {
          /** @type {PromiseWithResolvers<void>} */
          const gate = Promise.withResolvers();
          const error = new Error('source return() failed');
          let i = 0;
          /** @type {AsyncIterator<number>} */
          const iterator = {
            next: async () => ({ done: false, value: i++ }),
            // Rejects at once, after letting item 1 settle to a running
            // iterator whose return() never settles: a late close.
            'return': async () => {
              gate.resolve();
              throw error;
            },
          };
          /** @type {AsyncIterableIterator<string>} */
          const wedged = {
            next: async () => ({ done: false, value: 'w' }),
            'return': () => new Promise(() => {}),
            [Symbol.asyncIterator]: () => wedged,
          };
          const it = bufferedAsyncMap({ [Symbol.asyncIterator]: () => iterator }, (x) => {
            if (x === 0) return 'v0';
            return /** @type {AsyncIterable<string>} */ (/** @type {unknown} */ ({
              async * [Symbol.asyncIterator] () { yield 'never-seen'; },
              /**
               * @param {(value: unknown) => void} resolve
               * @returns {Promise<void>}
               */
              // eslint-disable-next-line unicorn/no-thenable
              then (resolve) { return gate.promise.then(() => resolve(wedged)); },
            }));
          }, { mode, bufferSize: 2, cleanupTimeout: 5 });
          await it.next().should.eventually.have.property('value', 'v0');
          chai.expect(await outcomeOf(it.return())).to.deep.equal({ value: { done: true, value: undefined } });
        });

        it('should still surface a prompt return() error when cleanupTimeout is set but not reached', async () => {
          const { error, iterable } = source();
          const it = bufferedAsyncMap(iterable, async x => x, { mode, cleanupTimeout: 1000 });
          await it.next();
          chai.expect(await outcomeOf(it.return())).to.have.property('rejectedWith', error);
        });

        it('should swallow a late close: a callback settling to an iterator during cleanup', async () => {
          /** @type {PromiseWithResolvers<void>} */
          const gate = Promise.withResolvers();
          const late = innerIterator('L');
          let i = 0;
          /** @type {AsyncIterator<number>} */
          const iterator = {
            next: async () => ({ done: false, value: i++ }),
            // Healthy, and slow enough that the callback settles meanwhile.
            'return': async () => {
              gate.resolve();
              await flushMacrotask();
              return { done: true, value: undefined };
            },
          };
          // Item 1 fans out at dispatch (a thenable hybrid) and settles to
          // the late iterator only once cleanup has started.
          const it = bufferedAsyncMap({ [Symbol.asyncIterator]: () => iterator }, (x) => {
            if (x === 0) return 'v0';
            return /** @type {AsyncIterable<string>} */ (/** @type {unknown} */ ({
              async * [Symbol.asyncIterator] () { yield 'never-seen'; },
              /**
               * @param {(value: unknown) => void} resolve
               * @returns {Promise<void>}
               */
              // eslint-disable-next-line unicorn/no-thenable
              then (resolve) { return gate.promise.then(() => resolve(late.iterator)); },
            }));
          }, { mode, bufferSize: 2 });
          await it.next().should.eventually.have.property('value', 'v0');
          chai.expect(await outcomeOf(it.return())).to.deep.equal({ value: { done: true, value: undefined } });
          late.returnStub.should.have.been.calledOnce;
        });

        it('should resolve the per-callback abort listener\'s it.return() on a break (a second closer), and not crash', async () => {
          const { error, iterable } = source();
          /** @type {{ it?: import('../index.js').BufferedAsyncIterableIterator<number> }} */
          const ref = {};
          /** @type {Array<Promise<{ value: unknown } | { rejectedWith: unknown }>>} */
          const listenerCloses = [];
          ref.it = bufferedAsyncMap(iterable, async (x, { signal }) => {
            signal.addEventListener('abort', () => {
              // Un-awaited on purpose; tracked only to assert its outcome.
              if (ref.it) listenerCloses.push(outcomeOf(ref.it.return()));
            });
            return x;
          }, { mode });
          const iterator = ref.it;
          /** @type {unknown} */
          let loop;
          const unhandled = await captureUnhandled(async () => {
            loop = await outcomeOf(breakAfter(iterator));
          });
          unhandled.should.deep.equal([]);
          chai.expect(loop).to.have.property('rejectedWith', error);
          listenerCloses.length.should.be.above(0);
          for (const close of listenerCloses) {
            chai.expect(await close).to.deep.equal({ value: { done: true, value: undefined } });
          }
        });

        it('should not crash when a per-callback abort listener calls it.return() inside a fail-fast commit', async () => {
          const { iterable, returnStub } = source();
          /** @type {{ it?: import('../index.js').BufferedAsyncIterableIterator<number> }} */
          const ref = {};
          ref.it = bufferedAsyncMap(iterable, async (x, { signal }) => {
            // Un-awaited, the way such a listener is usually written.
            signal.addEventListener('abort', () => { ref.it?.return(); });
            if (x === 1) throw new Error('callback failed');
            return x;
          }, { mode, errors: 'fail-fast', bufferSize: 3 });
          const iterator = ref.it;
          const unhandled = await captureUnhandled(async () => {
            // The close inside the commit precedes any next() claim, so it
            // swallows the committed error too (documented); what matters
            // here is that its own return() error is not unhandled.
            await outcomeOf((async () => {
              // eslint-disable-next-line no-unused-vars
              for await (const _ of iterator) { /* consume */ }
            })());
          });
          unhandled.should.deep.equal([]);
          returnStub.should.have.been.calledOnce;
        });
      });

      it('should not call return() on exhaustion, so nothing surfaces', async () => {
        const { iterable, returnStub } = source({ count: 3 });
        /** @type {unknown[]} */
        const seen = [];
        for await (const value of bufferedAsyncMap(iterable, async x => x, { mode })) seen.push(value);
        seen.should.have.length(3);
        returnStub.should.not.have.been.called;
      });
    });
  }

  for (const mode of ORDERED_MODES) {
    describe(`mode: '${mode}', errors: 'fail-in-order'`, () => {
      it('should reject the next() that reaches the failure with it, not the return() error', async () => {
        const { iterable, returnStub } = source();
        const failure = new Error('callback failed');
        const it = bufferedAsyncMap(iterable, async (x) => {
          if (x === 1) throw failure;
          return x;
        }, { mode, errors: 'fail-in-order', bufferSize: 3 });
        await it.next().should.eventually.have.property('value', 0);
        chai.expect(await outcomeOf(it.next())).to.have.property('rejectedWith', failure);
        chai.expect(await outcomeOf(it.return())).to.deep.equal({ value: { done: true, value: undefined } });
        returnStub.should.have.been.calledOnce;
      });

      it('should surface a plain close while a failure is observed but not yet committed', async () => {
        const { error, iterable } = source();
        const it = bufferedAsyncMap(iterable, async (x) => {
          if (x === 1) throw new Error('callback failed');
          return x;
        }, { mode, errors: 'fail-in-order', bufferSize: 3 });
        await it.next().should.eventually.have.property('value', 0);
        await flushMacrotask();
        chai.expect(await outcomeOf(it.return())).to.have.property('rejectedWith', error);
      });

      it('should not crash when a per-callback abort listener calls it.return() inside the commit', async () => {
        const { iterable } = source();
        /** @type {{ it?: import('../index.js').BufferedAsyncIterableIterator<number> }} */
        const ref = {};
        ref.it = bufferedAsyncMap(iterable, async (x, { signal }) => {
          signal.addEventListener('abort', () => { ref.it?.return(); });
          if (x === 1) throw new Error('callback failed');
          return x;
        }, { mode, errors: 'fail-in-order', bufferSize: 3 });
        const iterator = ref.it;
        const unhandled = await captureUnhandled(async () => {
          await outcomeOf((async () => {
            // eslint-disable-next-line no-unused-vars
            for await (const _ of iterator) { /* consume */ }
          })());
        });
        unhandled.should.deep.equal([]);
      });
    });
  }

  for (const mode of /** @type {const} */ (['unordered', 'ordered'])) {
    it(`should swallow an unconsumed fan-out's return() error (mode: '${mode}')`, async () => {
      const { iterable, returnStub: sourceReturn } = source({ returnBehaviour: 'resolve' });
      const unconsumed = innerIterator('U');
      // Item 0 is plain data; item 1 settles to an iterator the consumer
      // never reaches before the break.
      const it = bufferedAsyncMap(iterable, (x) => (x === 1 ? unconsumed.iterator : `v${x}`), { mode, bufferSize: 2 });
      await it.next().should.eventually.have.property('value', 'v0');
      await flushMacrotask();
      chai.expect(await outcomeOf(it.return())).to.deep.equal({ value: { done: true, value: undefined } });
      sourceReturn.should.have.been.calledOnce;
      unconsumed.returnStub.should.have.been.calledOnce;
    });
  }

  it('should surface the return() error of an eagerly-ordered lane the consumer has not reached: its iterator is live', async () => {
    const { iterable } = source({ returnBehaviour: 'resolve' });
    let n = 0;
    /** @type {AsyncIterableIterator<string>} */
    const head = {
      next: async () => ({ done: false, value: `h${n++}` }),
      'return': async () => ({ done: true, value: undefined }),
      [Symbol.asyncIterator]: () => head,
    };
    const later = innerIterator('L1');
    const it = bufferedAsyncMap(iterable, (x) => (x === 0 ? head : (x === 1 ? later.iterator : `v${x}`)), { mode: 'eagerly-ordered', bufferSize: 2 });
    await it.next().should.eventually.have.property('value', 'h0');
    await flushMacrotask();
    chai.expect(await outcomeOf(it.return())).to.have.property('rejectedWith', later.error);
    later.returnStub.should.have.been.calledOnce;
  });

  it('should swallow the return() error of a lane abandoned past a fail-in-order boundary (closeAbandoned)', async () => {
    const { iterable, returnStub: sourceReturn } = source({ returnBehaviour: 'resolve' });
    const abandoned = innerIterator('A');
    // Item 1 fails only after lane 2 has dispatched and stepped its
    // iterator: a lane past the boundary at dispatch time is left to cleanup
    // instead (an unconsumed fan-out, swallowed the same way).
    const it = bufferedAsyncMap(iterable, (x) => {
      if (x === 1) {
        return (async () => {
          await flushMacrotask();
          throw new Error('callback failed');
        })();
      }
      if (x === 2) return abandoned.iterator;
      return `v${x}`;
    }, { mode: 'eagerly-ordered', errors: 'fail-in-order', bufferSize: 3 });
    await it.next().should.eventually.have.property('value', 'v0');
    await flushMacrotask();
    // Closed early by closeAbandoned (no commit yet: the consumer has not
    // reached position 1), before the consumer's close.
    abandoned.returnStub.should.have.been.calledOnce;
    chai.expect(await outcomeOf(it.return())).to.deep.equal({ value: { done: true, value: undefined } });
    sourceReturn.should.have.been.calledOnce;
    abandoned.returnStub.should.have.been.calledOnce;
  });
});
