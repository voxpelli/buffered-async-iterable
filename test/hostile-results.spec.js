/* eslint-disable promise/prefer-await-to-then, unicorn/no-thenable -- thenable hybrids and rejection envelopes are the hostile shapes under test */

import chai from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import {
  bufferedAsyncMap,
} from '../index.js';
import {
  callableAsyncIterable,
  collectNextOutcomes,
  expectSingleRejectionThenDone,
  promisableTimeout,
  unwrapCapturedError,
} from './utils.js';

chai.use(chaiAsPromised);
chai.use(sinonChai);
chai.should();

/**
 * A source whose n:th result object is hostile (throwing getter / Proxy
 * trap); every result before it is a plain value. Timer-free itself; this
 * file runs WITHOUT sinon fake timers (several specs use real timers — a
 * 20 ms source delay, setImmediate flushes, a 200 ms wedge detector —
 * adding fake timers here would deadlock them).
 *
 * @param {number} hostileAt zero-based index of the hostile result
 * @param {() => object} makeHostile
 * @param {{ 'return'?: import('sinon').SinonStub }} [hooks]
 * @returns {AsyncIterable<string>}
 */
function sourceWithHostileResult (hostileAt, makeHostile, hooks = {}) {
  let i = 0;
  return {
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        const index = i++;
        if (index === hostileAt) return /** @type {*} */ (makeHostile());
        if (index > hostileAt + 4) return { done: true, value: undefined };
        return { done: false, value: `item${index}` };
      },
      'return': hooks.return ?? (async () => ({ done: true, value: undefined })),
    }),
  };
}

/** @type {(item: string) => *} */
const truthyNonObjectIteratorCallback = () => ({ [Symbol.asyncIterator]: () => 42 });

/**
 * A data object that merely carries a non-callable Symbol.asyncIterator member.
 *
 * @returns {*}
 */
const nonCallableMemberShape = () => ({ [Symbol.asyncIterator]: undefined, tag: 'data' });

/**
 * An IteratorResult proxy that answers every unknown key — the private ERR
 * symbol included — with a fresh same-realm Error while forwarding the real
 * done/value reads. The strongest envelope spoof a foreign result can mount.
 *
 * @returns {object}
 */
const makeSpoofEnvelope = () => new Proxy({ done: false, value: 'real' }, {
  has: () => true,
  get: (t, k) => k in t ? t[/** @type {keyof typeof t} */ (k)] : new Error('spoofed'),
});

/**
 * A valid IteratorResult readable ONLY through [[Get]]: every other Proxy
 * trap throws. Native for-await accepts it (IteratorComplete/IteratorValue
 * are plain Gets), so the library must too.
 *
 * @param {boolean} done
 * @param {unknown} [value]
 * @returns {object}
 */
function getOnlyResult (done, value) {
  const traps = [
    'defineProperty', 'deleteProperty', 'getOwnPropertyDescriptor', 'getPrototypeOf', 'has',
    'isExtensible', 'ownKeys', 'preventExtensions', 'set', 'setPrototypeOf',
  ];
  /** @type {ProxyHandler<object>} */
  const handler = Object.fromEntries(traps.map(trap => [trap, () => { throw new Error(`${trap} trap must not be consulted`); }]));
  return new Proxy({ done, value }, handler);
}

/**
 * @param {string[]} values
 * @returns {AsyncIterable<string>}
 */
function getOnlyResultSource (values) {
  return {
    [Symbol.asyncIterator]: () => {
      let i = 0;
      return {
        next: async () => /** @type {*} */ (i < values.length ? getOnlyResult(false, values[i++]) : getOnlyResult(true)),
      };
    },
  };
}

/**
 * A nested iterable whose first result is the error-tag spoof.
 *
 * @returns {AsyncIterable<string>}
 */
function spoofThenDoneIterable () {
  return {
    [Symbol.asyncIterator]: () => {
      let i = 0;
      return {
        next: async () => /** @type {*} */ (i++ === 0 ? makeSpoofEnvelope() : { done: true, value: undefined }),
      };
    },
  };
}

/**
 * A native promise for `settled` carrying an own `then` override. for-await's
 * Await adopts a native promise through the internal PerformPromiseThen, so
 * the override is never invoked natively.
 *
 * @template T
 * @param {T} settled
 * @param {'throws' | 'never-calls'} behaviour
 * @returns {Promise<T>}
 */
function withOwnThen (settled, behaviour) {
  const promise = Promise.resolve(settled);
  Object.defineProperty(promise, 'then', {
    value: behaviour === 'throws'
      ? () => { throw new Error('own then must not be invoked'); }
      : () => {},
  });
  return promise;
}

/**
 * A source whose value steps are produced by `wrap` (the final done step is
 * a plain promise), optionally with a `.return()`.
 *
 * @param {string[]} values
 * @param {(result: IteratorResult<string, undefined>) => unknown} wrap
 * @param {() => unknown} [onReturn]
 * @returns {AsyncIterable<string>}
 */
function wrappedStepSource (values, wrap, onReturn) {
  return {
    [Symbol.asyncIterator]: () => {
      let i = 0;
      return {
        next: () => /** @type {*} */ (i < values.length
          ? wrap({ done: false, value: /** @type {string} */ (values[i++]) })
          : Promise.resolve({ done: true, value: undefined })),
        ...onReturn && { 'return': () => /** @type {*} */ (onReturn()) },
      };
    },
  };
}

/**
 * @param {IteratorResult<string, undefined>} result
 * @returns {Promise<IteratorResult<string, undefined>>}
 */
const plainStep = (result) => Promise.resolve(result);

/**
 * @param {AsyncIterable<unknown>} iterable
 * @returns {Promise<unknown[]>}
 */
async function drainNatively (iterable) {
  /** @type {unknown[]} */
  const seen = [];
  for await (const value of iterable) seen.push(value);
  return seen;
}

/** @returns {AsyncGenerator<string>} */
async function * innerPair () {
  yield 'i1';
  yield 'i2';
}

/** @type {Array<[name: string, make: () => object]>} */
const hostileThrowables = [
  ['a revoked Proxy', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
  }],
  ['a Proxy whose getPrototypeOf trap throws', () => new Proxy({}, {
    getPrototypeOf () { throw new Error('getPrototypeOf trap'); },
  })],
];

/**
 * Throws each hostile value from one site, in every ordering and errors
 * mode, and asserts: exactly one rejection, an Error carrying the hostile
 * value as its `cause` (identity), done afterwards, and no unhandled
 * rejections. Identity checks use `===` only — chai's inspection of the
 * hostile value would itself hit the throwing traps.
 *
 * @param {(hostile: object) => { source: AsyncIterable<string> | string[], callback: (item: string) => Promise<string> | AsyncIterable<string> }} makeSite
 * @returns {Promise<void>}
 */
async function expectHostileThrowsNormalized (makeSite) {
  /** @type {unknown[]} */
  const unhandled = [];
  /** @type {(reason: unknown) => void} */
  const listener = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', listener);

  try {
    for (const [hostileName, makeHostile] of hostileThrowables) {
      for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
        for (const errors of /** @type {const} */ (['fail-eventually', 'fail-fast'])) {
          const label = `${hostileName}, mode: ${mode}, ${errors}`;
          const hostile = makeHostile();
          const { callback, source } = makeSite(hostile);
          // bufferSize 1: a throwing source is pulled once, so exactly one
          // error is produced in every mode.
          const iterator = bufferedAsyncMap(source, callback, { bufferSize: 1, errors, mode });
          const outcomes = await collectNextOutcomes(iterator, 4);
          // Let any stray rejection reach the process listener.
          await new Promise(resolve => setImmediate(resolve));

          const rejections = outcomes.filter(o => o.rejected);
          chai.expect(rejections.length, label).to.equal(1);
          const err = rejections[0]?.value;
          chai.expect(err instanceof Error, label).to.equal(true);
          chai.expect(/** @type {Error} */ (err).cause === hostile, label).to.equal(true);
          expectSingleRejectionThenDone(outcomes, err);
          chai.expect(unhandled.length, label).to.equal(0);
        }
      }
    }
  } finally {
    process.off('unhandledRejection', listener);
  }
}

/**
 * Shadows a function's own `call` property — still a valid method for
 * native Call(), which never reads it.
 *
 * @template {(...args: any[]) => unknown} F
 * @param {F} fn
 * @returns {F}
 */
const shadowCall = (fn) => Object.defineProperty(fn, 'call', { value: undefined });

/**
 * @param {number} count
 * @returns {Promise<void>}
 */
const tick = async (count) => {
  for (let i = 0; i < count; i++) await undefined;
};

/** @param {(value: string) => void} resolve */
const resolveToData = (resolve) => { resolve('data'); };

/** @returns {AsyncGenerator<number>} */
async function * twoItemsApart () {
  yield 0;
  await tick(5);
  yield 1;
}

/** @returns {AsyncGenerator<string>} */
async function * runningTwo () {
  yield 'r0';
  yield 'r1';
}

describe('bufferedAsyncMap() hostile iterator results', () => {
  // Envelope pipeline contract: no foreign-object read may reject a buffer
  // slot. Native for-await parity: IteratorComplete/IteratorValue are
  // ?-propagating, so a throwing done/value getter surfaces as a consumer
  // error — never as an unhandledRejection or an infinite rejection loop.

  it('routes a throwing done-getter through fail-eventually (single identity rejection, cleanup runs)', async () => {
    const doneErr = new Error('done-getter boom');
    const sourceReturn = sinon.stub().resolves({ done: true, value: undefined });
    /** @type {AbortSignal | undefined} */
    let capturedSignal;

    const iterator = bufferedAsyncMap(
      sourceWithHostileResult(1, () => ({ get done () { throw doneErr; } }), { 'return': sourceReturn }),
      async (item, { signal }) => {
        capturedSignal = signal;
        return item;
      },
      { bufferSize: 1 }
    );

    const outcomes = await collectNextOutcomes(iterator, 4);

    // Pre-fix: EVERY next() rejected with the same error forever, the source
    // was never closed and the per-callback signal never aborted.
    expectSingleRejectionThenDone(outcomes, doneErr);
    sourceReturn.should.have.been.calledOnce;
    chai.expect(capturedSignal?.aborted).to.equal(true);
  });

  it('routes a throwing done-getter through fail-fast (identity, then done)', async () => {
    const doneErr = new Error('done-getter fail-fast');

    const iterator = bufferedAsyncMap(
      sourceWithHostileResult(1, () => ({ get done () { throw doneErr; } })),
      async (item) => item,
      { bufferSize: 1, errors: 'fail-fast' }
    );

    const outcomes = await collectNextOutcomes(iterator, 4);
    expectSingleRejectionThenDone(outcomes, doneErr);
  });

  it('routes a throwing done-getter in a sub-iterator result through the errors mode (every ordering mode)', async () => {
    // Sub-iterator twin of the main-arm done-getter specs: a stream error
    // (as for for-await), never a rejected slot.
    const doneErr = new Error('sub done-getter boom');

    for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
      const iterator = bufferedAsyncMap(
        ['a'],
        () => sourceWithHostileResult(1, () => ({ get done () { throw doneErr; } })),
        { bufferSize: 1, mode }
      );

      const outcomes = await collectNextOutcomes(iterator, 4);
      chai.expect(outcomes[0], `mode: ${mode}`).to.deep.equal({ rejected: false, value: { value: 'item0' } });
      // The rejection lands on the second pull, so a done follows it: a
      // rejection on the last pull alone would leave nothing to check.
      chai.expect(outcomes[1], `mode: ${mode}`).to.deep.equal({ rejected: true, value: doneErr });
      expectSingleRejectionThenDone(outcomes, doneErr);
    }
  });

  it('does not emit unhandledRejection when a hostile slot is spliced un-raced', async () => {
    /** @type {unknown[]} */
    const unhandled = [];
    /** @type {(reason: unknown) => void} */
    const listener = (reason) => { unhandled.push(reason); };
    process.on('unhandledRejection', listener);

    try {
      // ordered:true + immediate return(): the hostile slots are spliced by
      // cleanup without ever being raced. (In unordered mode a prior next()
      // races every slot and would swallow the rejection — this is the
      // un-raced shape that crashed the process pre-fix.)
      const iterator = bufferedAsyncMap(
        sourceWithHostileResult(0, () => ({ get done () { throw new Error('done-getter'); } })),
        async (item) => item,
        { bufferSize: 4, ordered: true }
      );
      await iterator.return();
      // Let any stray rejection reach the process listener.
      await new Promise(resolve => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', listener);
    }

    unhandled.should.be.an('array').with.length(0);
  });

  // for-await reads an IteratorResult through [[Get]] alone, never `in`: a
  // valid result whose has-trap (or any other non-get trap) throws iterates.

  it('iterates get-only IteratorResult proxies like native for-await (source, every ordering mode)', async () => {
    /** @type {unknown[]} */
    const native = [];
    for await (const value of getOnlyResultSource(['s0', 's1', 's2'])) native.push(value);
    native.should.deep.equal(['s0', 's1', 's2']);

    for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
      /** @type {unknown[]} */
      const seen = [];
      for await (const value of bufferedAsyncMap(getOnlyResultSource(['s0', 's1', 's2']), async (item) => item, { mode })) {
        seen.push(value);
      }
      chai.expect(seen, `mode: ${mode}`).to.deep.equal(native);
    }
  });

  it('iterates get-only IteratorResult proxies like native for-await (sub-iterator, every ordering mode)', async () => {
    /** @type {unknown[]} */
    const native = [];
    for await (const value of getOnlyResultSource(['n0', 'n1'])) native.push(value);
    native.should.deep.equal(['n0', 'n1']);

    for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
      /** @type {unknown[]} */
      const seen = [];
      for await (const value of bufferedAsyncMap(['a'], () => getOnlyResultSource(['n0', 'n1']), { mode })) {
        seen.push(value);
      }
      chai.expect(seen, `mode: ${mode}`).to.deep.equal(native);
    }
  });

  it('treats an error-tag spoof as an ordinary result in every ordering mode (both arms)', async () => {
    // The spoof answers has() true and [[Get]] of the private tag with an
    // Error; only WeakSet membership brands, so it classifies by done/value.
    /** @type {unknown[]} */
    const nativeSource = [];
    for await (const value of sourceWithHostileResult(1, makeSpoofEnvelope)) nativeSource.push(value);
    chai.expect(nativeSource[1]).to.equal('real');

    for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
      /** @type {unknown[]} */
      const seenSource = [];
      for await (const value of bufferedAsyncMap(sourceWithHostileResult(1, makeSpoofEnvelope), async (item) => item, { mode })) {
        seenSource.push(value);
      }
      chai.expect(seenSource, `source, mode: ${mode}`).to.deep.equal(nativeSource);

      /** @type {unknown[]} */
      const seenNested = [];
      for await (const value of bufferedAsyncMap(['a'], spoofThenDoneIterable, { mode })) {
        seenNested.push(value);
      }
      chai.expect(seenNested, `sub-iterator, mode: ${mode}`).to.deep.equal(['real']);
    }
  });

  it('is not fooled by a Proxy has-trap that lies about the internal error tag (main arm)', async () => {
    // A has-trap answering `true` for every key spoofs the private ERR
    // symbol check. Pre-fix that classified the result as an internal
    // error envelope with an `undefined` error: iteration ended silently
    // mid-stream and the still-open source was never .return()ed. The
    // brand-verify makes it fall through to the done/value reads — native
    // for-await parity: falsy `done`, yield the (undefined) `value`.
    const sourceReturn = sinon.stub().resolves({ done: true, value: undefined });

    const iterator = bufferedAsyncMap(
      sourceWithHostileResult(1, () => new Proxy({}, { has: () => true }), { 'return': sourceReturn }),
      async (item) => item,
      { bufferSize: 1 }
    );

    /** @type {unknown[]} */
    const seen = [];
    for await (const value of iterator) {
      seen.push(value);
      if (seen.length === 2) break;
    }

    seen.should.deep.equal(['item0', undefined]);
    sourceReturn.should.have.been.calledOnce;
  });

  it('is not fooled by a Proxy has-trap that lies about the internal error tag (sub-iterator arm)', async () => {
    let n = 0;
    /** @type {(item: string) => AsyncIterable<string>} */
    const callback = () => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          n += 1;
          if (n === 1) return { done: false, value: 'sub-1' };
          if (n === 2) return /** @type {*} */ (new Proxy({}, { has: () => true }));
          return { done: true, value: undefined };
        },
      }),
    });

    /** @type {unknown[]} */
    const seen = [];
    for await (const value of bufferedAsyncMap(['a'], callback, { bufferSize: 1 })) {
      seen.push(value);
    }

    // Pre-fix the lying proxy silently terminated the sub-iterator after
    // 'sub-1'; the spoof-proof classification yields the proxied
    // (undefined) value and keeps pulling to the real done.
    seen.should.deep.equal(['sub-1', undefined]);
  });

  it('is not fooled by a get-trap answering the error tag with a same-realm Error (main arm)', async () => {
    // Stronger spoof than a lying has-trap alone: the get-trap answers the
    // private ERR symbol with a genuine Error instance. Pre-fix the
    // instanceof brand accepted it — the real value was dropped, the
    // spoofed Error surfaced as a stream error, and (classified as a
    // protocol-closed rejection) the source was never .return()ed. The
    // WeakSet brand makes it fall through to the done/value reads, exactly
    // like native for-await: 'real' is delivered.
    /** @type {unknown[]} */
    const seen = [];
    for await (const value of bufferedAsyncMap(sourceWithHostileResult(1, makeSpoofEnvelope), async (item) => item, { bufferSize: 1 })) {
      seen.push(value);
    }

    chai.expect(seen[1]).to.equal('real');
    seen.length.should.be.greaterThan(2); // iteration continued past the spoof
  });

  it('is not fooled by a get-trap answering the error tag with a same-realm Error (sub-iterator arm)', async () => {
    let n = 0;
    /** @type {(item: string) => AsyncIterable<string>} */
    const callback = () => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          n += 1;
          if (n === 1) return /** @type {*} */ (makeSpoofEnvelope());
          return { done: true, value: undefined };
        },
      }),
    });

    /** @type {unknown[]} */
    const seen = [];
    for await (const value of bufferedAsyncMap(['a'], callback, { bufferSize: 1 })) {
      seen.push(value);
    }

    seen.should.deep.equal(['real']);
  });

  it('fans out a callback-result Proxy whose has-trap denies the member the get-trap provides', async () => {
    // GetMethod consults only [[Get]]; `for await` iterates this proxy. A
    // dispatch gate probing with `in` (has-trap says no) delivered the raw
    // proxy as a plain value instead — the gate must classify by [[Get]].
    const proxy = new Proxy({}, {
      has: () => false,
      get: (_t, k) => k === Symbol.asyncIterator ? () => innerPair() : undefined,
    });

    /** @type {unknown[]} */
    const seen = [];
    for await (const value of bufferedAsyncMap(['a'], () => /** @type {*} */ (proxy))) {
      seen.push(value);
    }

    seen.should.deep.equal(['i1', 'i2']);
  });

  it('reads a foreign return member once at cleanup and invokes the captured method', async () => {
    // A stateful getter (method on the first read, gone on the second) must
    // still get its cleanup: truthy-check-then-reinvoke read it twice and
    // silently invoked nothing.
    let reads = 0;
    let invoked = 0;
    const iterator = {
      next: async () => new Promise(() => {}), // wedged — close happens while open
      get 'return' () {
        reads += 1;
        if (reads === 1) {
          return async () => {
            invoked += 1;
            return { done: true, value: undefined };
          };
        }
      },
    };

    const buffered = bufferedAsyncMap({ [Symbol.asyncIterator]: () => /** @type {*} */ (iterator) }, async (/** @type {*} */ x) => x, { bufferSize: 1 });
    const pull = buffered.next().catch(() => {});
    await promisableTimeout(10);
    await buffered.return();
    await pull;

    reads.should.equal(1);
    invoked.should.equal(1);
  });

  it('returns a shared iterator exactly once when two items resolve to the same iterable', async () => {
    let returns = 0;
    const shared = /** @type {*} */ ({
      [Symbol.asyncIterator] () { return this; },
      next: async () => new Promise(() => {}), // never yields
      'return': async () => {
        returns += 1;
        return { done: true, value: undefined };
      },
    });

    const iterator = bufferedAsyncMap([0, 1], () => shared, { bufferSize: 2 });
    const pull = iterator.next().catch(() => {});
    await promisableTimeout(10);
    await iterator.return();
    await pull;

    returns.should.equal(1);
  });

  it('accepts a callable IteratorResult, matching for-await (spec Object includes functions)', async () => {
    // ECMA-262 only requires Type(result) is Object — function objects
    // qualify. Pre-fix `isObject` rejected them as malformed while native
    // for-await yields their value.
    const fnResult = /** @type {*} */ (Object.assign(() => {}, { done: false, value: 'callable-x' }));
    let n = 0;
    /** @type {AsyncIterable<string>} */
    const source = {
      [Symbol.asyncIterator]: () => ({
        next: async () => (++n === 1 ? fnResult : { done: true, value: undefined }),
      }),
    };

    /** @type {unknown[]} */
    const seen = [];
    for await (const value of bufferedAsyncMap(source, async (item) => item, { bufferSize: 1 })) {
      seen.push(value);
    }

    seen.should.deep.equal(['callable-x']);
  });

  it('attributes a throwing value-getter to the source read, not the callback, and still closes the source', async () => {
    const sourceReturn = sinon.stub().resolves({ done: true, value: undefined });
    const callback = sinon.stub().resolvesArg(0);

    const iterator = bufferedAsyncMap(
      sourceWithHostileResult(1, () => ({
        done: false,
        get value () {
          // eslint-disable-next-line no-throw-literal
          throw 'value-getter boom';
        },
      }), { 'return': sourceReturn }),
      callback,
      { bufferSize: 1 }
    );

    const outcomes = await collectNextOutcomes(iterator, 3);
    const rejection = /** @type {Error} */ (outcomes.find(o => o.rejected)?.value);

    // Pre-fix the throw was accidentally caught by the callback-dispatch try
    // and labeled 'Unknown callback error' while the source stayed open.
    rejection.message.should.equal('Failed to read source iterator next() result');
    chai.expect(rejection.cause).to.equal('value-getter boom');
    sourceReturn.should.have.been.calledOnce;
  });

  it('yields the resolution of a thenable async-iterable hybrid callback result', async () => {
    // `await callbackResult` unwraps via .then, so the awaited value is NOT
    // the iterable that was dispatched — the re-check must yield it as a
    // plain value (pinned so the throw-safe re-check can never regress this).
    const hybrid = {
      async * [Symbol.asyncIterator] () {
        yield 'never-seen';
      },
      /** @param {(v: string) => void} resolve */
      then (resolve) {
        resolve('FROM-THEN');
      },
    };
    /** @type {(item: string) => *} */
    const callback = () => hybrid;

    /** @type {string[]} */
    const collected = [];
    for await (const value of bufferedAsyncMap(['a'], callback)) {
      collected.push(value);
    }

    collected.should.deep.equal(['FROM-THEN']);
  });

  describe('a thenable hybrid that resolves to a Proxy throwing only on its Symbol.asyncIterator re-read', () => {
    // The re-read of the settled callback result happens inside the
    // envelope pipeline's try (e6eed7a part c): its throw is a stream error
    // of the callback, delivered by the error policy. Read outside the try
    // it escaped raw, ahead of sibling values. The hybrid fans out at
    // dispatch (it carries Symbol.asyncIterator); its then() resolves to a
    // Proxy that answers undefined to every other read, so only the
    // re-read throws.
    const recheckErr = new Error('Symbol.asyncIterator re-read failed');
    /**
     * @param {string} item
     * @returns {unknown}
     */
    const callback = (item) => item === 'a'
      ? {
          async * [Symbol.asyncIterator] () { yield 'never'; },
          then (/** @type {(value: unknown) => void} */ resolve) {
            resolve(new Proxy({}, {
              get (_target, key) {
                if (key === Symbol.asyncIterator) throw recheckErr;
              },
            }));
          },
        }
      : Promise.resolve(`val-${item}`);

    /** @type {Array<{ after: string, before: string[], errors: 'fail-eventually' | 'fail-fast' | 'fail-in-order', mode: 'unordered' | 'ordered' | 'eagerly-ordered' }>} */
    const rows = [
      { after: 'the sibling values', before: ['val-b', 'val-c'], errors: 'fail-eventually', mode: 'unordered' },
      { after: 'the sibling values', before: ['val-b', 'val-c'], errors: 'fail-eventually', mode: 'ordered' },
      { after: 'the sibling values', before: ['val-b', 'val-c'], errors: 'fail-eventually', mode: 'eagerly-ordered' },
      { after: 'nothing', before: [], errors: 'fail-fast', mode: 'unordered' },
      { after: 'nothing', before: [], errors: 'fail-fast', mode: 'ordered' },
      { after: 'nothing', before: [], errors: 'fail-fast', mode: 'eagerly-ordered' },
      { after: 'nothing', before: [], errors: 'fail-in-order', mode: 'ordered' },
      { after: 'nothing', before: [], errors: 'fail-in-order', mode: 'eagerly-ordered' },
    ];

    for (const { after, before, errors, mode } of rows) {
      it(`delivers the re-read error through the policy, after ${after} (mode: ${mode}, errors: ${errors})`, async () => {
        const iterator = bufferedAsyncMap(['a', 'b', 'c'], callback, /** @type {import('../index.js').BufferedAsyncMapOptions} */ ({ errors, mode }));

        const outcomes = await collectNextOutcomes(iterator, before.length + 3);

        outcomes.slice(0, before.length).map(o => /** @type {IteratorResult<unknown>} */ (o.value).value).should.have.members(before);
        for (const o of outcomes.slice(0, before.length)) o.rejected.should.equal(false);
        expectSingleRejectionThenDone(outcomes.slice(before.length), recheckErr);
      });
    }
  });

  describe('a callback result that is a running iterator and a thenable', () => {
    // `await callbackResult` reads `then`: the getter can throw, the method
    // can reject, or it can resolve to something other than the iterator.
    // When the await throws, the running iterator is left to nobody else,
    // so cleanup closes it (its finally runs). When it settles, the
    // resolution is what is delivered and the thenable itself is left as
    // nested for-await leaves it: never stepped, never closed (holding it
    // until cleanup grew the heap per item, and closing it at once truncates
    // another holder; see "a shared running iterator" below).
    const thenErr = new Error('then failed');
    /** @typedef {{ variantName: string, decorate: (g: object) => void, settles?: 'data' | 'iterator' }} Variant */
    /** @type {Variant} */
    const thenGetterThrows = {
      variantName: 'a then getter that throws',
      decorate: (g) => Object.defineProperty(g, 'then', { get () { throw thenErr; } }),
    };
    /** @type {Variant} */
    const thenRejects = {
      variantName: 'a then that rejects',
      decorate: (g) => Object.defineProperty(g, 'then', {
        value: (/** @type {unknown} */ _resolve, /** @type {(err: Error) => void} */ reject) => { reject(thenErr); },
      }),
    };
    /** @type {Variant} */
    const thenResolvesToData = {
      variantName: 'a then that resolves to plain data',
      decorate: (g) => Object.defineProperty(g, 'then', {
        value: (/** @type {(value: string) => void} */ resolve) => { resolve('plain-data'); },
      }),
      settles: 'data',
    };
    /** @type {Variant} */
    const thenResolvesToIterator = {
      variantName: 'a then that resolves to another iterator',
      decorate: (g) => Object.defineProperty(g, 'then', {
        value: (/** @type {(value: AsyncGenerator<string>) => void} */ resolve) => {
          resolve((async function * other () { yield 'o0'; yield 'o1'; })());
        },
      }),
      settles: 'iterator',
    };

    // One cell per dispatch site per shape: fillOneSlot serves the
    // unordered and ordered modes, admitOneLane eagerly-ordered. The error
    // policy is spread across the cells: it only changes which generic
    // mutant also dies, never this mechanism's (suite audit R7, R8).
    /** @type {Array<{ errors: 'fail-eventually' | 'fail-fast', inOrder: boolean, mode: 'unordered' | 'eagerly-ordered', variant: Variant }>} */
    const cells = [
      { errors: 'fail-eventually', inOrder: false, mode: 'unordered', variant: thenGetterThrows },
      { errors: 'fail-fast', inOrder: true, mode: 'eagerly-ordered', variant: thenGetterThrows },
      { errors: 'fail-fast', inOrder: false, mode: 'unordered', variant: thenRejects },
      { errors: 'fail-eventually', inOrder: true, mode: 'eagerly-ordered', variant: thenRejects },
      { errors: 'fail-eventually', inOrder: false, mode: 'unordered', variant: thenResolvesToData },
      { errors: 'fail-eventually', inOrder: true, mode: 'eagerly-ordered', variant: thenResolvesToData },
      { errors: 'fail-fast', inOrder: false, mode: 'unordered', variant: thenResolvesToIterator },
      { errors: 'fail-fast', inOrder: true, mode: 'eagerly-ordered', variant: thenResolvesToIterator },
    ];

    for (const { errors, inOrder, mode, variant: { decorate, settles, variantName } } of cells) {
      const title = settles
        ? `delivers the resolution and leaves the thenable open when it has ${variantName} (mode: ${mode}, errors: ${errors})`
        : `closes it once when it has ${variantName} (mode: ${mode}, errors: ${errors})`;

      it(title, async () => {
        let finalized = false;
        let returnCalls = 0;
        let nextCalls = 0;

        async function * running () {
          try {
            yield 'g0';
            yield 'g1';
          } finally {
            finalized = true;
          }
        }

        const handedOff = running();
        await handedOff.next(); // the callback has already started it
        const originalNext = handedOff.next.bind(handedOff);
        handedOff.next = () => {
          nextCalls += 1;
          return originalNext();
        };
        const originalReturn = handedOff.return.bind(handedOff);
        handedOff.return = (value) => {
          returnCalls += 1;
          return originalReturn(value);
        };
        decorate(handedOff);

        /** @type {(item: number) => *} */
        const callback = (item) => (item === 1 ? handedOff : Promise.resolve(`v${item}`));
        const iterator = bufferedAsyncMap([0, 1, 2], callback, /** @type {import('../index.js').BufferedAsyncMapOptions} */ ({ bufferSize: 3, mode, errors }));

        /** @type {unknown[]} */
        const values = [];
        /** @type {unknown} */
        let caught;
        try {
          for await (const value of iterator) values.push(value);
        } catch (err) {
          caught = err;
        }

        if (settles) {
          chai.expect(caught).to.equal(undefined);
          // The resolution, as plain data or materialized as a fan-out.
          const expected = settles === 'data' ? ['v0', 'plain-data', 'v2'] : ['v0', 'o0', 'o1', 'v2'];
          if (inOrder) values.should.deep.equal(expected);
          else values.should.have.members(expected);
          // Exactly as nested for-await leaves it: `await` unwrapped it.
          returnCalls.should.equal(0);
          finalized.should.equal(false);
        } else {
          chai.expect(caught).to.equal(thenErr);
          returnCalls.should.equal(1);
          finalized.should.equal(true);
        }
        nextCalls.should.equal(0);
      });
    }
  });

  describe('a thenable fan-out settling after close to an object whose next getter throws', () => {
    // The late hand-off is closed if it is an iterator (closeHandedOff); a
    // throwing `next` getter means it is not one this can close, so the
    // throw is swallowed there. Escaping, it reached the dispatch catch,
    // which then closed the settled thenable itself: nested for-await
    // leaves a thenable that settled open.
    for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
      it(`resolves the close and leaves the settled thenable open (mode: ${mode})`, async () => {
        /** @type {PromiseWithResolvers<void>} */
        const gate = Promise.withResolvers();
        let nextGetterReads = 0;
        const settledTo = {
          get next () {
            nextGetterReads += 1;
            throw new Error('next getter failed');
          },
        };
        const returnSpy = sinon.spy(async () => ({ done: true, value: undefined }));
        const hybrid = {
          [Symbol.asyncIterator] () { return this; },
          next: async () => ({ done: true, value: undefined }),
          'return': returnSpy,
          then (/** @type {(value: unknown) => void} */ resolve) {
            return gate.promise.then(() => resolve(settledTo), () => {});
          },
        };

        let dispatched = false;
        const iterator = bufferedAsyncMap([1], () => {
          dispatched = true;
          return hybrid;
        }, { mode });
        const isDispatched = () => dispatched;
        while (!isDispatched()) await undefined;
        const closed = iterator.return();
        gate.resolve();
        for (let i = 0; i < 20; i++) await undefined;

        const closeResult = await closed;
        closeResult.should.deep.equal({ done: true, value: undefined });
        nextGetterReads.should.equal(1);
        returnSpy.should.not.have.been.called;
      });
    }
  });

  describe('a shared running iterator that is a thenable for one item only', () => {
    // The callback returns ONE running iterator for two items. For one of
    // them it is a thenable settling to data at that await (a `then` getter
    // that answers once); for the other it is a plain fan-out. Closing the
    // settled one at once would truncate the other holder, whichever comes
    // first. Nested for-await delivers every page and the data.
    // The reduced witness of the 40aa6db regression: one cell per dispatch
    // site (suite audit R8b).
    /** @type {Array<{ inOrder: boolean, mode: 'unordered' | 'eagerly-ordered', thenAt: 'the later item' }>} */
    const sharedCells = [
      { inOrder: false, mode: 'unordered', thenAt: 'the later item' },
      { inOrder: true, mode: 'eagerly-ordered', thenAt: 'the later item' },
    ];
    for (const { inOrder, mode, thenAt } of sharedCells) {
      it(`does not truncate the other holder when it is a thenable for ${thenAt} (mode: ${mode})`, async () => {
        let finalized = false;

        async function * pages () {
          try {
            for (let page = 0; page < 4; page++) {
              await tick(20);
              yield `p${page}`;
            }
          } finally {
            finalized = true;
          }
        }

        const shared = pages();
        const thenOnce = () => {
          Object.defineProperty(shared, 'then', {
            configurable: true,
            get () {
              // @ts-ignore -- removing the own accessor installed above
              delete shared.then;
              return resolveToData;
            },
          });
          return shared;
        };

        const thenItem = 1;
        const iterator = bufferedAsyncMap(twoItemsApart(), (item) => (item === thenItem ? thenOnce() : shared), { mode, bufferSize: 2 });

        /** @type {unknown[]} */
        const values = [];
        for await (const value of iterator) values.push(value);

        values.should.have.members(['p0', 'p1', 'p2', 'p3', 'data']);
        if (inOrder) values.should.deep.equal(['p0', 'p1', 'p2', 'p3', 'data']);
        finalized.should.equal(true);
      });
    }
  });

  for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
    it(`closes the malformed resolution of a running thenable iterator, not the thenable (mode: ${mode})`, async () => {
      // The await settles, so the thenable is left open (above); its
      // resolution is a running iterator whose Symbol.asyncIterator returns
      // a non-object: a callback error, and that resolution is closed.
      let thenableReturns = 0;
      let resolvedReturns = 0;

      const resolved = runningTwo();
      await resolved.next();
      resolved.return = async () => {
        resolvedReturns += 1;
        return { done: true, value: undefined };
      };
      Object.defineProperty(resolved, Symbol.asyncIterator, { value: () => 5 });

      const thenable = runningTwo();
      await thenable.next();
      thenable.return = async () => {
        thenableReturns += 1;
        return { done: true, value: undefined };
      };
      Object.defineProperty(thenable, 'then', {
        value: (/** @type {(value: unknown) => void} */ resolve) => { resolve(resolved); },
      });

      const iterator = bufferedAsyncMap([0], () => thenable, { mode });

      /** @type {unknown} */
      let caught;
      try {
        for await (const value of iterator) chai.expect.fail(`unexpected value ${String(value)}`);
      } catch (err) {
        caught = err;
      }

      chai.expect(caught).to.be.an('error');
      resolvedReturns.should.equal(1);
      thenableReturns.should.equal(0);
    });
  }

  for (const mode of /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered'])) {
    it(`closes a running thenable iterator whose then getter closes the stream, then throws (mode: ${mode})`, async () => {
      let finalized = false;
      let returnCalls = 0;

      async function * running () {
        try {
          yield 'g0';
          yield 'g1';
        } finally {
          finalized = true;
        }
      }

      const handedOff = running();
      await handedOff.next(); // the callback has already started it
      const originalReturn = handedOff.return.bind(handedOff);
      handedOff.return = (value) => {
        returnCalls += 1;
        return originalReturn(value);
      };

      /** @type {{ close?: () => unknown }} */
      const stream = {};
      // The await reads `then`: the getter closes the stream, so cleanup
      // has already run when the dispatch gives the result up.
      Object.defineProperty(handedOff, 'then', {
        get () {
          stream.close?.();
          throw new Error('then failed');
        },
      });

      /** @type {(item: number) => *} */
      const callback = (item) => (item === 1 ? handedOff : Promise.resolve(`v${item}`));
      const iterator = bufferedAsyncMap([0, 1], callback, { bufferSize: 2, mode });
      stream.close = () => iterator.return();

      /** @type {unknown[]} */
      const values = [];
      for await (const value of iterator) values.push(value);

      returnCalls.should.equal(1);
      finalized.should.equal(true);
    });
  }

  it('yields a hybrid resolving to a throwing-has Proxy (GetMethod: only [[Get]] is consulted)', async () => {
    // The dispatch does a single [[Get]] of the member — a has-trap is
    // never invoked (GetMethod parity). This proxy's untrapped get forwards
    // to the empty target: nullish member, so the resolution is plain data.
    const hostileProxy = new Proxy({}, { has () { throw new Error('has must not be consulted'); } });
    /** @type {(item: string) => *} */
    const callback = () => ({
      async * [Symbol.asyncIterator] () {
        yield 'never-seen';
      },
      /** @param {(v: unknown) => void} resolve */
      then (resolve) {
        resolve(hostileProxy);
      },
    });

    /** @type {unknown[]} */
    const collected = [];
    for await (const value of bufferedAsyncMap(['a'], callback)) {
      collected.push(value);
    }

    collected.should.deep.equal([hostileProxy]);
  });

  it('routes a hybrid resolving to a Proxy whose member read throws through the errors mode', async () => {
    const recheckErr = new Error('recheck-get boom');
    /** @type {(item: string) => *} */
    const callback = () => ({
      async * [Symbol.asyncIterator] () {
        yield 'never-seen';
      },
      /** @param {(v: unknown) => void} resolve */
      then (resolve) {
        resolve(new Proxy({}, { get () { throw recheckErr; } }));
      },
    });

    const flow = (async () => {
      // eslint-disable-next-line no-unused-vars, no-empty
      for await (const _value of bufferedAsyncMap(['a'], callback)) {}
    })()
      .then(
        () => { throw new Error('Expected a rejection'); },
        err => ({ rejectedWith: err })
      );

    const outcome = await flow;
    chai.expect(unwrapCapturedError(outcome.rejectedWith)).to.equal(recheckErr);
  });

  it('surfaces a branded TypeError when [Symbol.asyncIterator]() returns null, without livelocking', async () => {
    // The original defect: a falsy iterator entered subIterators and the
    // refill loop starved the event loop permanently (process needed
    // SIGKILL). GetMethod parity: a CALLABLE member whose invocation
    // returns a non-object is the same protocol violation it is for
    // for-await — a branded TypeError through the errors mode, never a
    // livelock and never silently treated as data.
    const hybrid = {
      // eslint-disable-next-line unicorn/no-null -- the falsy-iterator return is exactly the hostile shape under test
      [Symbol.asyncIterator]: () => null,
    };
    /** @type {(item: string) => *} */
    const callback = () => hybrid;

    const outcomes = await collectNextOutcomes(bufferedAsyncMap(['a'], callback), 3);

    const rejections = outcomes.filter(o => o.rejected);
    rejections.should.have.length(1);
    const err = unwrapCapturedError(rejections[0]?.value);
    err.should.be.instanceOf(TypeError);
    err.message.should.equal('Expected the callback result Symbol.asyncIterator method to return an object');
  });

  it('surfaces the same branded TypeError for a truthy non-object iterator', async () => {
    // Pre-fix the truthy sibling (`() => 42`) took a different path: 42
    // entered subIterators and the failure surfaced later as an unbranded
    // 'Unknown subiterator error' wrapping "iterator.next is not a
    // function". Falsy and truthy non-objects now fail identically.
    const outcomes = await collectNextOutcomes(bufferedAsyncMap(['a'], truthyNonObjectIteratorCallback), 3);

    const rejections = outcomes.filter(o => o.rejected);
    rejections.should.have.length(1);
    const err = unwrapCapturedError(rejections[0]?.value);
    err.should.be.instanceOf(TypeError);
    err.message.should.equal('Expected the callback result Symbol.asyncIterator method to return an object');
  });

  it('yields a result with a non-callable Symbol.asyncIterator member, from sync and async callbacks alike', async () => {
    // GetMethod: a nullish/non-callable member means "not async iterable" —
    // the result is plain data. Pre-fix the sync-callback path (dispatch
    // sees the raw object) threw an unbranded TypeError while the
    // async-callback path (dispatch sees the promise) yielded the object.
    for (const callback of [() => nonCallableMemberShape(), async () => nonCallableMemberShape()]) {
      /** @type {*[]} */
      const collected = [];
      for await (const value of bufferedAsyncMap(['a'], /** @type {*} */ (callback))) {
        collected.push(value);
      }

      collected.should.have.length(1);
      collected[0].should.have.property('tag', 'data');
    }
  });

  it('fans out a callable callback result carrying Symbol.asyncIterator (for-await parity)', async () => {
    // ECMA "Type(x) is Object" includes functions, so `for await (… of fn)`
    // iterates a function carrying a callable Symbol.asyncIterator. The
    // dispatch-time gate has to agree with the consume-time GetMethod read,
    // which already accepts callables — otherwise this is silently delivered
    // as a plain value instead of being fanned out.
    /** @type {*[]} */
    const collected = [];
    for await (const value of bufferedAsyncMap(['x'], () => callableAsyncIterable)) {
      collected.push(value);
    }

    collected.should.deep.equal(['a', 'b']);
  });

  it('closes a sub-iterator exactly once when several in-flight pulls all resolve malformed', async () => {
    const subReturn = sinon.stub().resolves({ done: true, value: undefined });

    /** @type {AsyncIterable<string>} */
    const subIterable = {
      [Symbol.asyncIterator]: () => ({
        next: async () => /** @type {*} */ (42),
        'return': subReturn,
      }),
    };

    // The source's FIRST next() is delayed so its done-terminals are
    // consumed first — the buffer is then EMPTY when the sub-iterator
    // registers, and fillQueue dispatches four sub pulls in one synchronous
    // pass, before the first malformed handler can retire the sub-iterator
    // from the rotation. Pre-fix each of the four pushed a duplicate
    // pendingCloses entry → four .return() calls.
    let mainPulls = 0;
    /** @type {AsyncIterable<string>} */
    const source = {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          mainPulls += 1;
          if (mainPulls === 1) {
            await promisableTimeout(20);
            return { done: false, value: 'x' };
          }
          return { done: true, value: undefined };
        },
      }),
    };

    // The callback returns the AsyncIterable directly (not via an async
    // wrapper) so the sub-iterator path engages.
    const iterator = bufferedAsyncMap(source, () => subIterable, { bufferSize: 4 });

    const outcomes = await collectNextOutcomes(iterator, 10);
    outcomes.some(o => o.rejected).should.equal(true);

    subReturn.should.have.been.calledOnce;
  });

  describe('step and close results settled like for-await', () => {
    // Await semantics, for next() and return() results alike: one
    // `constructor` read of a native promise, no instance `then` lookup on
    // it, no second `then` read of the settled IteratorResult.

    const modes = /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered']);

    it('adopts a next() promise without invoking its own then override (every ordering mode, both arms)', async () => {
      for (const behaviour of /** @type {const} */ (['throws', 'never-calls'])) {
        /**
         * @param {IteratorResult<string, undefined>} result
         * @returns {Promise<IteratorResult<string, undefined>>}
         */
        const wrap = (result) => withOwnThen(result, behaviour);
        const native = await drainNatively(wrappedStepSource(['v0', 'v1'], wrap));
        native.should.deep.equal(['v0', 'v1']);

        for (const mode of modes) {
          const label = `${behaviour}, mode: ${mode}`;
          const source = await drainNatively(bufferedAsyncMap(wrappedStepSource(['v0', 'v1'], wrap), async (item) => item, { mode }));
          chai.expect(source, `source, ${label}`).to.deep.equal(native);
          const nested = await drainNatively(bufferedAsyncMap(['a'], () => wrappedStepSource(['v0', 'v1'], wrap), { mode }));
          chai.expect(nested, `sub-iterator, ${label}`).to.deep.equal(native);
        }
      }
    });

    it('surfaces a throwing constructor getter on a next() promise as a stream error (every ordering mode, both arms)', async () => {
      const ctorErr = new Error('constructor getter');
      /**
       * @param {IteratorResult<string, undefined>} result
       * @returns {Promise<IteratorResult<string, undefined>>}
       */
      const wrap = (result) => {
        const promise = Promise.resolve(result);
        Object.defineProperty(promise, 'constructor', { get () { throw ctorErr; } });
        return promise;
      };

      // Native: the PromiseResolve throw rejects the iteration.
      const native = await drainNatively(wrappedStepSource(['v0'], wrap)).catch(err => ({ rejectedWith: err }));
      chai.expect(native).to.deep.equal({ rejectedWith: ctorErr });

      for (const mode of modes) {
        for (const [arm, makeIterator] of /** @type {const} */ ([
          ['source', () => bufferedAsyncMap(wrappedStepSource(['v0'], wrap), async (item) => item, { bufferSize: 1, mode })],
          ['sub-iterator', () => bufferedAsyncMap(['a'], () => wrappedStepSource(['v0'], wrap), { bufferSize: 1, mode })],
        ])) {
          // Construction pulls eagerly but must not throw: the failure is a
          // stream error delivered by next(), exactly once.
          const iterator = makeIterator();
          const outcomes = await collectNextOutcomes(iterator, 3);
          chai.expect(outcomes.filter(o => o.rejected).length, `${arm}, mode: ${mode}`).to.equal(1);
          expectSingleRejectionThenDone(outcomes, ctorErr);
        }
      }
    });

    it('reads a settled next() result\'s then no more often than for-await does (every ordering mode, both arms)', async () => {
      let thenReads = 0;
      /**
       * @param {IteratorResult<string, undefined>} result
       * @returns {Promise<IteratorResult<string, undefined>>}
       */
      const wrap = (result) => {
        const counted = { ...result };
        Object.defineProperty(counted, 'then', {
          get () {
            thenReads += 1;
          },
        });
        return Promise.resolve(counted);
      };

      await drainNatively(wrappedStepSource(['v0', 'v1'], wrap));
      const nativeReads = thenReads;

      for (const mode of modes) {
        thenReads = 0;
        await drainNatively(bufferedAsyncMap(wrappedStepSource(['v0', 'v1'], wrap), async (item) => item, { mode }));
        chai.expect(thenReads, `source, mode: ${mode}`).to.equal(nativeReads);

        thenReads = 0;
        await drainNatively(bufferedAsyncMap(['a'], () => wrappedStepSource(['v0', 'v1'], wrap), { mode }));
        chai.expect(thenReads, `sub-iterator, mode: ${mode}`).to.equal(nativeReads);
      }
    });

    it('routes a synchronously-throwing next() through fail-eventually exactly once (every ordering mode, both arms)', async () => {
      const syncErr = new Error('sync next');
      /** @returns {never} */
      const wrap = () => { throw syncErr; };

      for (const mode of modes) {
        for (const [arm, makeIterator] of /** @type {const} */ ([
          ['source', () => bufferedAsyncMap(wrappedStepSource(['v0'], wrap), async (item) => item, { bufferSize: 1, mode })],
          ['sub-iterator', () => bufferedAsyncMap(['a'], () => wrappedStepSource(['v0'], wrap), { bufferSize: 1, mode })],
        ])) {
          const outcomes = await collectNextOutcomes(makeIterator(), 3);
          chai.expect(outcomes.filter(o => o.rejected).length, `${arm}, mode: ${mode}`).to.equal(1);
          expectSingleRejectionThenDone(outcomes, syncErr);
        }
      }
    });

    it('closes through a .return() promise whose own then never calls back (every ordering mode, both arms)', async () => {
      let returnCalls = 0;
      const onReturn = () => {
        returnCalls += 1;
        return withOwnThen({ done: true, value: undefined }, 'never-calls');
      };
      /**
       * @param {AsyncIterable<unknown>} iterable
       * @returns {Promise<string>}
       */
      const breakAfterFirst = (iterable) => Promise.race([
        (async () => {
          // eslint-disable-next-line no-unreachable-loop -- break after the first value is the point
          for await (const value of iterable) {
            chai.expect(value).to.equal('v0');
            break;
          }
          return 'closed';
        })(),
        promisableTimeout(200).then(() => 'wedged'),
      ]);

      chai.expect(await breakAfterFirst(wrappedStepSource(['v0', 'v1'], plainStep, onReturn))).to.equal('closed');

      for (const mode of modes) {
        returnCalls = 0;
        const source = await breakAfterFirst(bufferedAsyncMap(wrappedStepSource(['v0', 'v1'], plainStep, onReturn), async (item) => item, { bufferSize: 1, mode }));
        chai.expect([source, returnCalls], `source, mode: ${mode}`).to.deep.equal(['closed', 1]);

        returnCalls = 0;
        const nested = await breakAfterFirst(bufferedAsyncMap(['a'], () => wrappedStepSource(['v0', 'v1'], plainStep, onReturn), { bufferSize: 1, mode }));
        chai.expect([nested, returnCalls], `sub-iterator, mode: ${mode}`).to.deep.equal(['closed', 1]);
      }
    });
  });

  describe('hostile thrown values', () => {
    // A thrown value whose `instanceof` check itself throws (revoked Proxy,
    // throwing getPrototypeOf trap) must still surface as a normalized Error
    // carrying it as `cause`, never as the brand check's TypeError.

    it('normalizes a hostile value thrown from the source next()', async () => {
      await expectHostileThrowsNormalized((hostile) => ({
        source: {
          [Symbol.asyncIterator]: () => ({
            next: async () => { throw hostile; },
          }),
        },
        callback: async (item) => item,
      }));
    });

    it('normalizes a hostile value thrown from the callback', async () => {
      await expectHostileThrowsNormalized((hostile) => ({
        source: ['a'],
        callback: async () => { throw hostile; },
      }));
    });

    it('normalizes a hostile value thrown from a nested async-iterable step', async () => {
      await expectHostileThrowsNormalized((hostile) => ({
        source: ['a'],
        callback: async function * () { throw hostile; },
      }));
    });
  });

  // Native Call() never reads a function's own `call` property; a captured
  // foreign method must be invoked the same way.
  describe('captured methods whose own `call` is shadowed', () => {
    const modes = /** @type {const} */ (['unordered', 'ordered', 'eagerly-ordered']);

    for (const mode of modes) {
      it(`invokes the source return() (mode: ${mode})`, async () => {
        const returnStub = shadowCall(sinon.stub().resolves({ done: true, value: undefined }));
        const iterator = bufferedAsyncMap(
          { [Symbol.asyncIterator]: () => ({ next: async () => ({ done: false, value: 1 }), 'return': returnStub }) },
          async (item) => item,
          { mode }
        );

        await iterator.next();
        await iterator.return();

        returnStub.should.have.been.calledOnce;
      });

      it(`invokes a sub-iterator return() (mode: ${mode})`, async () => {
        const returnStub = shadowCall(sinon.stub().resolves({ done: true, value: undefined }));
        const iterator = bufferedAsyncMap(
          [0],
          () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: false, value: 1 }), 'return': returnStub }) }),
          { mode }
        );

        await iterator.next();
        await iterator.return();

        returnStub.should.have.been.calledOnce;
      });

      it(`invokes the callback result's Symbol.asyncIterator (mode: ${mode})`, async () => {
        const iterator = bufferedAsyncMap(
          [0],
          () => ({ [Symbol.asyncIterator]: shadowCall(async function * () { yield 'a'; }) }),
          { mode }
        );

        await iterator.next().should.eventually.deep.equal({ value: 'a' });
        await iterator.next().should.eventually.deep.equal({ done: true, value: undefined });
      });

      it(`invokes the input's Symbol.asyncIterator (mode: ${mode})`, async () => {
        const iterator = bufferedAsyncMap(
          { [Symbol.asyncIterator]: shadowCall(async function * () { yield 'a'; }) },
          async (item) => item,
          { mode }
        );

        await iterator.next().should.eventually.deep.equal({ value: 'a' });
        await iterator.next().should.eventually.deep.equal({ done: true, value: undefined });
      });

      it(`invokes the input's Symbol.iterator (mode: ${mode})`, async () => {
        const iterator = bufferedAsyncMap(
          { [Symbol.iterator]: shadowCall(function * () { yield 'a'; }) },
          async (item) => item,
          { mode }
        );

        await iterator.next().should.eventually.deep.equal({ value: 'a' });
        await iterator.next().should.eventually.deep.equal({ done: true, value: undefined });
      });
    }
  });
});
