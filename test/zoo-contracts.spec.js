import chai from 'chai';

import {
  bufferedAsyncMap,
} from '../index.js';
import {
  asyncGenerator,
  badReturn,
  blocked,
  endless,
  hostile,
  lockHolding,
  makeLock,
  nonQueuing,
  noReturn,
  oneShotQueue,
  outOfOrder,
  queuing,
  shared,
  thenable,
} from './helpers/zoo.js';

chai.should();
const { expect } = chai;

// Contract family × zoo model × mode (test/helpers/zoo.js). Each row names
// its model and carries its own expectation; nothing here branches on the
// mode or the model. The zoo is timer-free, so "promptly" is "settled
// before the next macrotask".

/** @typedef {'unordered' | 'ordered' | 'eagerly-ordered'} Mode */
/** @typedef {import('./helpers/zoo.js').ZooModel} ZooModel */
/** @typedef {{ state: 'pending' } | { state: 'fulfilled', value: unknown } | { state: 'rejected', reason: unknown }} Outcome */

/** @type {Mode[]} */
const MODES = ['unordered', 'ordered', 'eagerly-ordered'];

/**
 * @param {Promise<unknown>} promise
 * @returns {Promise<Outcome>}
 */
const outcomeBeforeMacrotask = (promise) => {
  /** @type {Promise<Outcome>} */
  const recorded = (async () => {
    try {
      return { state: 'fulfilled', value: await promise };
    } catch (err) {
      return { reason: err, state: 'rejected' };
    }
  })();
  /** @type {Promise<Outcome>} */
  const pending = new Promise(resolve => setImmediate(() => resolve({ state: 'pending' })));
  return Promise.race([recorded, pending]);
};

/**
 * @param {AsyncIterable<unknown>} iterable
 * @returns {Promise<unknown>}
 */
const firstThenBreak = async (iterable) => {
  // eslint-disable-next-line no-unreachable-loop -- the break is the close under test
  for await (const value of iterable) return value;
};

const LONG = Array.from({ length: 50 }, (_, i) => i);

// --- C-CLS-4: a break closes every open iterator exactly once ---

/**
 * @typedef CloseRow
 * @property {string} model
 * @property {'source' | 'inner'} role
 * @property {Mode} mode
 * @property {() => ZooModel} make
 * @property {'fulfilled' | 'rejected'} close the break's own outcome: a plain close surfaces a return() error
 * @property {number} returnCalls
 * @property {boolean} [finallyRan] generator models
 */

/** @type {CloseRow[]} */
const CLOSE_ROWS = MODES.flatMap(mode => [
  { close: /** @type {const} */ ('fulfilled'), finallyRan: true, make: () => asyncGenerator({ values: LONG }), mode, model: 'Z1 asyncGenerator', returnCalls: 1, role: /** @type {const} */ ('source') },
  { close: /** @type {const} */ ('fulfilled'), make: () => queuing({ values: LONG }), mode, model: 'Z2 queuing', returnCalls: 1, role: /** @type {const} */ ('source') },
  { close: /** @type {const} */ ('fulfilled'), make: () => outOfOrder({ values: LONG }), mode, model: 'Z4 outOfOrder', returnCalls: 1, role: /** @type {const} */ ('source') },
  { close: /** @type {const} */ ('fulfilled'), make: () => hostile({ values: LONG }), mode, model: 'Z7 hostile', returnCalls: 1, role: /** @type {const} */ ('source') },
  { close: /** @type {const} */ ('fulfilled'), make: () => endless(), mode, model: 'Z9 endless', returnCalls: 1, role: /** @type {const} */ ('source') },
  { close: /** @type {const} */ ('fulfilled'), make: () => oneShotQueue({ values: LONG }), mode, model: 'Z11 oneShotQueue', returnCalls: 1, role: /** @type {const} */ ('source') },
  { close: /** @type {const} */ ('rejected'), make: () => badReturn({ kind: 'reject', values: LONG }), mode, model: 'Z12 badReturn (rejects)', returnCalls: 1, role: /** @type {const} */ ('source') },
  { close: /** @type {const} */ ('rejected'), make: () => badReturn({ kind: 'nonObject', values: LONG }), mode, model: 'Z12 badReturn (non-object)', returnCalls: 1, role: /** @type {const} */ ('source') },
  { close: /** @type {const} */ ('fulfilled'), make: () => noReturn({ values: LONG }), mode, model: 'Z13 noReturn', returnCalls: 0, role: /** @type {const} */ ('source') },
  { close: /** @type {const} */ ('fulfilled'), finallyRan: true, make: () => asyncGenerator({ values: LONG }), mode, model: 'Z1 asyncGenerator', returnCalls: 1, role: /** @type {const} */ ('inner') },
  { close: /** @type {const} */ ('fulfilled'), make: () => queuing({ values: LONG }), mode, model: 'Z2 queuing', returnCalls: 1, role: /** @type {const} */ ('inner') },
  { close: /** @type {const} */ ('fulfilled'), make: () => nonQueuing({ values: LONG }), mode, model: 'Z3 nonQueuing', returnCalls: 1, role: /** @type {const} */ ('inner') },
  { close: /** @type {const} */ ('fulfilled'), make: () => endless(), mode, model: 'Z9 endless', returnCalls: 1, role: /** @type {const} */ ('inner') },
  { close: /** @type {const} */ ('rejected'), make: () => badReturn({ kind: 'syncThrow', values: LONG }), mode, model: 'Z12 badReturn (throws)', returnCalls: 1, role: /** @type {const} */ ('inner') },
  { close: /** @type {const} */ ('fulfilled'), make: () => noReturn({ values: LONG }), mode, model: 'Z13 noReturn', returnCalls: 0, role: /** @type {const} */ ('inner') },
]);

// --- C-PULL-3: a callback-returned iterator is stepped one next() at a time ---

/**
 * @typedef PullRow
 * @property {string} model
 * @property {Mode} mode
 * @property {number} holders how many items' callbacks return the one model
 * @property {() => ZooModel} make
 */

const FIVE = [1, 2, 3, 4, 5];
/** @type {PullRow[]} */
const PULL_ROWS = MODES.flatMap(mode => [
  { holders: 1, make: () => asyncGenerator({ values: FIVE }), mode, model: 'Z1 asyncGenerator' },
  { holders: 1, make: () => queuing({ values: FIVE }), mode, model: 'Z2 queuing' },
  { holders: 1, make: () => nonQueuing({ values: FIVE }), mode, model: 'Z3 nonQueuing' },
  { holders: 1, make: () => outOfOrder({ values: FIVE }), mode, model: 'Z4 outOfOrder' },
  { holders: 3, make: () => shared({ values: FIVE }), mode, model: 'Z5 shared' },
  { holders: 1, make: () => hostile({ values: FIVE }), mode, model: 'Z7 hostile' },
  { holders: 1, make: () => oneShotQueue({ values: FIVE }), mode, model: 'Z11 oneShotQueue' },
]);

// --- C-LIVE-2: lock-holding generators under an error still terminate ---

/** @type {Array<{ errors: 'fail-eventually' | 'fail-fast' | 'fail-in-order', mode: Mode }>} */
const LIVENESS_ROWS = [
  { errors: 'fail-eventually', mode: 'unordered' },
  { errors: 'fail-eventually', mode: 'ordered' },
  { errors: 'fail-eventually', mode: 'eagerly-ordered' },
  { errors: 'fail-fast', mode: 'unordered' },
  { errors: 'fail-fast', mode: 'ordered' },
  { errors: 'fail-fast', mode: 'eagerly-ordered' },
  { errors: 'fail-in-order', mode: 'ordered' },
  { errors: 'fail-in-order', mode: 'eagerly-ordered' },
];

describe('zoo contracts: family × model × mode', () => {
  describe('a break closes every open iterator exactly once [C-CLS-4]', () => {
    for (const { close, finallyRan, make, mode, model, returnCalls, role } of CLOSE_ROWS) {
      it(`closes the ${role} once, promptly (model: ${model}, mode: ${mode})`, async () => {
        const { iterable, log } = make();
        const consumed = role === 'source'
          ? bufferedAsyncMap(iterable, async (/** @type {unknown} */ item) => item, { mode })
          : bufferedAsyncMap(['x'], () => iterable, { mode });

        const outcome = await outcomeBeforeMacrotask(firstThenBreak(consumed));

        outcome.state.should.equal(close);
        log.returnCalls.should.equal(returnCalls);
        log.nextAfterReturn.should.equal(0);
        if (finallyRan !== undefined) log.finallyRan.should.equal(finallyRan);
      });
    }

    for (const mode of MODES) {
      it(`closes a live source blocked in next() through the cancel channel (model: Z8 blocked, mode: ${mode})`, async () => {
        /** @type {ZooModel | undefined} */
        let model;
        const consumed = bufferedAsyncMap((signal) => {
          model = blocked({ signal });
          return model.iterable;
        }, async (/** @type {unknown} */ item) => item, { mode });

        const outcome = await outcomeBeforeMacrotask(firstThenBreak(consumed));

        outcome.should.deep.equal({ state: 'fulfilled', value: 1 });
        expect(model?.log.finallyRan).to.equal(true);
      });

      it(`delivers a running thenable's resolution and leaves it unstepped and open (model: Z6 thenable, mode: ${mode})`, async () => {
        const { iterable, log, resolution } = thenable();
        const values = [];
        for await (const value of bufferedAsyncMap(['x'], () => iterable, { mode })) values.push(value);

        values.should.deep.equal([resolution]);
        log.nextCalls.should.equal(0);
        log.returnCalls.should.equal(0);
      });

      it(`closes a running thenable whose then rejects, once (model: Z6 thenable, mode: ${mode})`, async () => {
        const { iterable, log } = thenable({ settles: 'reject' });

        const outcome = await outcomeBeforeMacrotask((async () => {
          for await (const value of bufferedAsyncMap(['x'], () => iterable, { mode })) expect.fail(`unexpected ${String(value)}`);
        })());

        outcome.state.should.equal('rejected');
        log.nextCalls.should.equal(0);
        log.returnCalls.should.equal(1);
      });
    }
  });

  describe('a callback-returned iterator is stepped one next() at a time [C-PULL-3]', () => {
    for (const { holders, make, mode, model } of PULL_ROWS) {
      it(`never overlaps next() and delivers each value once (model: ${model}, mode: ${mode})`, async () => {
        const { iterable, log } = make();
        const values = [];
        for await (const value of bufferedAsyncMap(Array.from({ length: holders }, (_, i) => i), () => iterable, { mode })) values.push(value);

        log.maxInFlight.should.equal(1);
        log.nextAfterDone.should.be.at.most(holders - 1);
        values.should.have.members(FIVE);
        log.delivered.should.deep.equal(FIVE);
      });
    }
  });

  describe('lock-holding generators under an error still terminate [C-LIVE-2]', () => {
    for (const { errors, mode } of LIVENESS_ROWS) {
      it(`settles with the error and runs every entered generator's finally (model: Z10 lockHolding, mode: ${mode}, errors: ${errors})`, async () => {
        const failure = new Error('item 0 failed');
        const lock = makeLock();
        /** @type {ZooModel[]} */
        const generators = [];
        const consumed = bufferedAsyncMap([0, 1, 2], (item) => {
          if (item === 0) {
            // Fails once the generators are running and one holds the lock
            // (any of 3-8 hops; without the early close of abandoned
            // generators, the unordered and eagerly-ordered drains hung).
            return (async () => {
              for (let i = 0; i < 5; i++) await undefined;
              throw failure;
            })();
          }
          const model = lockHolding({ lock, values: [`${item}.a`, `${item}.b`] });
          generators.push(model);
          return model.iterable;
        }, /** @type {import('../index.js').BufferedAsyncMapOptions} */ ({ errors, mode }));

        const outcome = await outcomeBeforeMacrotask((async () => {
          for await (const value of consumed) expect(value).to.be.a('string');
        })());

        outcome.should.deep.equal({ reason: failure, state: 'rejected' });
        for (const { log } of generators) log.finallyRan.should.equal(log.entered);
        // The lock is free again.
        const release = await lock.acquire();
        release();
      });
    }
  });
});
