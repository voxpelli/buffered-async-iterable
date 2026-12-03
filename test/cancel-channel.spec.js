import { getEventListeners } from 'node:events';

import chai from 'chai';

import {
  bufferedAsyncMap,
  mergeIterables,
} from '../index.js';
import {
  callableAsyncIterable,
} from './utils.js';

chai.should();
const { expect } = chai;

// The cancel channel: `input` (or a mergeIterables element) may be a function
// `(signal) => iterable`, called once at construction with the internal
// signal, so a live source blocked in next() can end that wait on close.
// Timer-free: every source here settles through microtasks alone, so
// "promptly" is "settled before the next macrotask" — a close that waited on
// the blocked next() would still be pending then.

/** @typedef {'unordered' | 'ordered' | 'eagerly-ordered'} Mode */

/** @type {Mode[]} */
const MODES = ['unordered', 'ordered', 'eagerly-ordered'];
/** @type {Array<'ordered' | 'eagerly-ordered'>} */
const ORDERED_MODES = ['ordered', 'eagerly-ordered'];

/**
 * Rejects with the signal's reason once it aborts: the wait a live source
 * (a `tail -f`, `events.on(…, { signal })`) blocks its next() on.
 *
 * @param {AbortSignal} signal
 * @returns {Promise<never>}
 */
const waitForAbort = (signal) => new Promise((_resolve, reject) => {
  if (signal.aborted) {
    reject(signal.reason);
    return;
  }
  signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});

/**
 * @typedef LiveState
 * @property {number} calls
 * @property {AbortSignal[]} signals
 * @property {boolean} finallyRan
 * @property {boolean | undefined} abortedInFinally
 */

/** @returns {LiveState} */
const liveState = () => ({ calls: 0, signals: [], finallyRan: false, abortedInFinally: undefined });

/**
 * A live source: yields `values`, then blocks in next() until its signal
 * aborts.
 *
 * @param {LiveState} state
 * @param {number[]} [values]
 * @returns {(signal: AbortSignal) => AsyncIterable<number>}
 */
const liveSource = (state, values = [1, 2]) => (signal) => {
  state.calls++;
  state.signals.push(signal);
  return (async function * () {
    try {
      yield * values;
      await waitForAbort(signal);
    } finally {
      state.finallyRan = true;
      state.abortedInFinally = signal.aborted;
    }
  })();
};

/**
 * @param {Promise<unknown>} promise
 * @returns {Promise<{ state: 'pending' } | { state: 'fulfilled', value: unknown } | { state: 'rejected', reason: unknown }>}
 */
const outcomeBeforeMacrotask = (promise) => {
  /** @type {Promise<{ state: 'fulfilled', value: unknown } | { state: 'rejected', reason: unknown }>} */
  const recorded = (async () => {
    try {
      return { state: 'fulfilled', value: await promise };
    } catch (err) {
      return { reason: err, state: 'rejected' };
    }
  })();
  /** @type {Promise<{ state: 'pending' }>} */
  const pending = new Promise(resolve => setImmediate(() => resolve({ state: 'pending' })));
  return Promise.race([recorded, pending]);
};

/** @type {(item: number) => Promise<number>} */
const identity = async (item) => item;

const failure = new Error('item 2 failed');
/** @type {(item: number) => Promise<number>} */
const failOnTwo = async (item) => {
  if (item === 2) throw failure;
  return item;
};

/**
 * @param {AsyncIterable<number>} iterable
 * @returns {Promise<number[]>}
 */
const drain = async (iterable) => {
  const values = [];
  for await (const value of iterable) values.push(value);
  return values;
};

/**
 * @param {AsyncIterable<number>} iterable
 * @returns {Promise<number | undefined>}
 */
const firstThenBreak = async (iterable) => {
  // eslint-disable-next-line no-unreachable-loop -- the break is the close under test
  for await (const value of iterable) return value;
};

/**
 * The close paths, one row per mode: each completes before the next
 * macrotask with the source's finally run and its signal aborted.
 * fail-in-order rows exist for the ordered modes only.
 *
 * @type {Array<{ expected: { state: 'fulfilled', value: unknown } | { state: 'rejected', reason: unknown }, mode: Mode, path: string, run: (state: LiveState) => Promise<unknown> }>}
 */
const CLOSE_ROWS = [
  ...MODES.flatMap(mode => [
    {
      expected: { state: /** @type {const} */ ('fulfilled'), value: 1 },
      mode,
      path: 'break',
      run: (/** @type {LiveState} */ state) => firstThenBreak(bufferedAsyncMap(liveSource(state), identity, { mode })),
    },
    {
      expected: { state: /** @type {const} */ ('fulfilled'), value: { done: true, value: undefined } },
      mode,
      path: 'return()',
      run: async (/** @type {LiveState} */ state) => {
        const it = bufferedAsyncMap(liveSource(state), identity, { mode });
        await it.next();
        return it.return();
      },
    },
    {
      expected: { reason: failure, state: /** @type {const} */ ('rejected') },
      mode,
      path: 'external abort',
      run: async (/** @type {LiveState} */ state) => {
        const ac = new AbortController();
        const it = bufferedAsyncMap(liveSource(state), identity, { mode, signal: ac.signal });
        await it.next();
        await it.next();
        const parked = it.next();
        ac.abort(failure);
        return parked;
      },
    },
    {
      expected: { reason: failure, state: /** @type {const} */ ('rejected') },
      mode,
      path: 'fail-fast error',
      run: (/** @type {LiveState} */ state) => drain(bufferedAsyncMap(liveSource(state), failOnTwo, { errors: 'fail-fast', mode })),
    },
  ]),
  ...ORDERED_MODES.map(mode => ({
    expected: { reason: failure, state: /** @type {const} */ ('rejected') },
    mode,
    path: 'fail-in-order error',
    run: (/** @type {LiveState} */ state) => drain(bufferedAsyncMap(liveSource(state), failOnTwo, { errors: 'fail-in-order', mode })),
  })),
];

/** @type {*} */
const returnsNumber = () => 42;
/** @type {*} */
const returnsString = () => 'abc';

/** @type {Array<[string, unknown, RegExp]>} */
const BAD_RESULTS = [
  ['a number', 42, /Expected the input function to return an async iterable, iterable or array/],
  ['undefined', undefined, /Expected the input function to return an async iterable, iterable or array/],
  ['a promise (an async input function)', Promise.resolve([1]), /Expected the input function to return an async iterable, iterable or array \(synchronously: not a promise\)/],
  ['a bare function', () => [1], /Expected the input function to return an async iterable, iterable or array/],
  ['a non-callable Symbol.asyncIterator', { [Symbol.asyncIterator]: 1 }, /Expected the input function to return an async iterable, iterable or array/],
  ['a string', 'abc', /Expected the input function to not return a string/],
  ['an iterable whose Symbol.asyncIterator returns a non-object', { [Symbol.asyncIterator]: () => 1 }, /Expected the Symbol.asyncIterator method to return an object/],
];

describe('cancel channel: a function input', () => {
  describe('closing over a live source blocked in next()', () => {
    for (const { expected, mode, path, run } of CLOSE_ROWS) {
      it(`${mode}: ${path} completes promptly and the source's finally runs`, async () => {
        const state = liveState();

        const outcome = await outcomeBeforeMacrotask(run(state));

        outcome.should.deep.equal(expected);
        state.finallyRan.should.equal(true);
        expect(state.abortedInFinally).to.equal(true);
      });
    }
  });

  for (const mode of MODES) {
    describe(`mode: '${mode}'`, () => {
      it('hands the input the same signal every callback receives', async () => {
        const state = liveState();
        /** @type {AbortSignal[]} */
        const callbackSignals = [];
        const it = bufferedAsyncMap(liveSource(state), async (item, { signal }) => {
          callbackSignals.push(signal);
          return item;
        }, { mode });

        await it.next();
        await it.next();
        await it.return();

        callbackSignals.should.have.length(2);
        for (const signal of callbackSignals) signal.should.equal(state.signals[0]);
      });

      it('calls the input exactly once, at construction', async () => {
        const state = liveState();
        /** @type {(signal: AbortSignal) => Iterable<number>} */
        const input = (signal) => {
          state.calls++;
          state.signals.push(signal);
          return [1, 2, 3];
        };

        const it = bufferedAsyncMap(input, identity, { mode });
        state.calls.should.equal(1);
        state.signals[0]?.aborted.should.equal(false);

        const values = [];
        for await (const value of it) values.push(value);

        values.should.have.members([1, 2, 3]);
        state.calls.should.equal(1);
        state.signals[0]?.aborted.should.equal(true);
      });

      it('hands an already-aborted signal when options.signal was aborted', async () => {
        const state = liveState();
        const reason = new Error('pre-aborted');
        const it = bufferedAsyncMap(liveSource(state), identity, { mode, signal: AbortSignal.abort(reason) });

        state.signals[0]?.aborted.should.equal(true);
        const outcome = await it.next().catch(err => ({ rejectedWith: err }));
        outcome.should.deep.equal({ rejectedWith: reason });
      });
    });
  }

  describe('construction-time validation', () => {
    it('rethrows a throw from the input and aborts the signal it received', () => {
      const failure = new Error('factory failed');
      /** @type {AbortSignal | undefined} */
      let received;
      const ac = new AbortController();

      expect(() => bufferedAsyncMap((signal) => {
        received = signal;
        throw failure;
      }, identity, { signal: ac.signal })).to.throw(failure);

      expect(received?.aborted).to.equal(true);
      expect(received?.reason).to.equal(failure);
      // The external-signal linkage is released with it.
      getEventListeners(ac.signal, 'abort').length.should.equal(0);
    });

    for (const [name, result, message] of BAD_RESULTS) {
      it(`throws a TypeError when the input returns ${name}, and aborts the signal`, () => {
        /** @type {AbortSignal | undefined} */
        let received;
        /** @type {*} */
        const input = (/** @type {AbortSignal} */ signal) => {
          received = signal;
          return result;
        };
        expect(() => bufferedAsyncMap(input, identity)).to.throw(TypeError, message);
        expect(received?.aborted).to.equal(true);
      });
    }

    it('accepts a returned sync iterable and a returned array', async () => {
      const values = [];
      for await (const value of bufferedAsyncMap(() => new Set([1, 2]), identity)) values.push(value);
      for await (const value of bufferedAsyncMap(() => [3], identity)) values.push(value);
      values.should.have.members([1, 2, 3]);
    });

    it('never calls the input when the callback or the options are invalid', () => {
      let calls = 0;
      const input = () => {
        calls++;
        return [1];
      };
      // @ts-ignore
      expect(() => bufferedAsyncMap(input, 'not a function')).to.throw(TypeError, 'Expected callback to be a function');
      // @ts-ignore
      expect(() => bufferedAsyncMap(input, identity, { bufferSize: 0 })).to.throw(TypeError);
      calls.should.equal(0);
    });

    it('iterates a function carrying a protocol member, never calling it', async () => {
      const values = [];
      for await (const value of bufferedAsyncMap(callableAsyncIterable, async (/** @type {string} */ item) => item)) values.push(value);
      values.should.have.members(['a', 'b']);

      let calls = 0;
      const withIterator = Object.assign(() => {
        calls++;
        return [];
      }, { [Symbol.iterator]: function * () { yield 'c'; } });
      for await (const value of bufferedAsyncMap(withIterator, async (item) => item)) values.push(value);
      values.should.have.members(['a', 'b', 'c']);
      calls.should.equal(0);
    });

    it('still rejects a function carrying a non-callable protocol member', () => {
      let calls = 0;
      const input = Object.assign(() => {
        calls++;
        return [];
      }, { [Symbol.iterator]: 42 });
      // @ts-ignore
      expect(() => bufferedAsyncMap(input, identity)).to.throw(TypeError, 'Expected asyncIterable to have a callable Symbol.asyncIterator or Symbol.iterator');
      calls.should.equal(0);
    });
  });

  describe('mergeIterables function elements', () => {
    for (const mode of MODES) {
      it(`${mode}: calls each function element once at construction with one shared signal, aborted on close`, async () => {
        const first = liveState();
        const second = liveState();
        const it = mergeIterables([liveSource(first), [10], liveSource(second)], { mode });

        first.calls.should.equal(1);
        second.calls.should.equal(1);
        expect(first.signals[0]).to.equal(second.signals[0]);
        first.signals[0]?.aborted.should.equal(false);

        const outcome = await outcomeBeforeMacrotask(firstThenBreak(it));

        outcome.state.should.equal('fulfilled');
        first.calls.should.equal(1);
        second.calls.should.equal(1);
        first.signals[0]?.aborted.should.equal(true);
        first.finallyRan.should.equal(true);
      });
    }

    it('calls an element past the open-input cap too; only the signal reaches it on close', async () => {
      const first = liveState();
      let secondStarted = false;
      /** @type {AbortSignal | undefined} */
      let secondSignal;
      /** @type {(signal: AbortSignal) => AsyncIterable<number>} */
      const second = (signal) => {
        secondSignal = signal;
        return {
          [Symbol.asyncIterator]: () => {
            secondStarted = true;
            return (async function * () {})();
          },
        };
      };
      const it = mergeIterables([liveSource(first), second], { bufferSize: 1 });

      expect(secondSignal).to.equal(first.signals[0]);
      const { value } = await it.next();
      expect(value).to.equal(1);
      await it.return();

      secondStarted.should.equal(false);
      expect(secondSignal?.aborted).to.equal(true);
    });

    it('fails the construction when an element throws, aborting the signal earlier elements received', () => {
      const first = liveState();
      const failure = new Error('element failed');
      expect(() => mergeIterables([liveSource(first), () => { throw failure; }])).to.throw(failure);
      first.calls.should.equal(1);
      first.signals[0]?.aborted.should.equal(true);
    });

    it('rejects a non-iterable element result with its index', () => {
      const first = liveState();
      expect(() => mergeIterables([[1], liveSource(first), returnsNumber])).to.throw(TypeError, 'Expected input[2]() to have a callable Symbol.asyncIterator or Symbol.iterator');
      expect(() => mergeIterables([returnsString])).to.throw(TypeError, /Expected input\[0\]\(\).*strings are not merged char-by-char/);
      first.signals[0]?.aborted.should.equal(true);
    });

    it('never calls a function element when the options are invalid', () => {
      let calls = 0;
      // @ts-ignore
      expect(() => mergeIterables([() => { calls++; return [1]; }], { bufferSize: 0 })).to.throw(TypeError);
      calls.should.equal(0);
    });
  });
});
