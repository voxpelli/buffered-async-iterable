/* eslint-disable promise/prefer-await-to-then, unicorn/no-thenable -- hand-written iterators settle their own promises, and Z6 is a thenable by definition */

// The iterator zoo: one small model per foreign-iterator SHAPE that has
// exposed bugs (tests/architecture §0, Z1–Z13). Each factory returns
// `{ iterable, log }`; specs read the `log`, never a model's internals, and
// name the model in each table row. Timer-free: every settle is a microtask
// hop, so a spec can tell "settled" from "still pending" at the next
// macrotask. Test-only and deliberately dumb: these are the collaborators,
// not a second implementation of the library.

/**
 * @typedef ZooLog
 * @property {number} nextCalls
 * @property {number} inFlight
 * @property {number} maxInFlight next() calls in flight at once
 * @property {number} nextAfterDone next() calls made after a done result settled
 * @property {number} nextAfterReturn next() calls made after return() was called
 * @property {number} returnCalls
 * @property {boolean} started the iterator was obtained (Symbol.asyncIterator called)
 * @property {boolean} entered generator models only: the body began running (a generator closed before its first step never runs its finally)
 * @property {boolean} finallyRan generator models only
 * @property {unknown[]} delivered values handed out by next()
 */

/**
 * @typedef ZooModel
 * @property {AsyncIterable<unknown>} iterable
 * @property {ZooLog} log
 */

/** @returns {ZooLog} */
const newLog = () => ({
  delivered: [],
  entered: false,
  finallyRan: false,
  inFlight: 0,
  maxInFlight: 0,
  nextAfterDone: 0,
  nextAfterReturn: 0,
  nextCalls: 0,
  returnCalls: 0,
  started: false,
});

/**
 * @param {number} n
 * @returns {Promise<void>}
 */
const hops = async (n) => {
  for (let i = 0; i < n; i++) await undefined;
};

/** @typedef {{ next: () => Promise<IteratorResult<unknown>>, 'return'?: () => unknown }} RawIterator */

/**
 * Wraps an iterator with the shared instrumentation. It hands the library
 * the iterator's own promises (a generator's request queue is what the
 * library sees) and forwards `return` only if the iterator has one.
 *
 * @param {() => RawIterator} open
 * @param {ZooLog} log
 * @returns {AsyncIterable<unknown>}
 */
const instrumented = (open, log) => ({
  [Symbol.asyncIterator] () {
    log.started = true;
    const raw = open();
    let done = false;
    let returned = false;
    /** @type {AsyncIterator<unknown> & AsyncIterable<unknown>} */
    const it = {
      next () {
        log.nextCalls += 1;
        if (done) log.nextAfterDone += 1;
        if (returned) log.nextAfterReturn += 1;
        log.inFlight += 1;
        log.maxInFlight = Math.max(log.maxInFlight, log.inFlight);
        const step = raw.next();
        // An observer only: the library awaits `step` itself.
        // eslint-disable-next-line promise/catch-or-return
        step.then(result => {
          log.inFlight -= 1;
          if (result.done) done = true;
          else log.delivered.push(result.value);
          return result;
        }, () => { log.inFlight -= 1; });
        return step;
      },
      [Symbol.asyncIterator] () { return it; },
    };
    const rawReturn = raw.return;
    if (typeof rawReturn === 'function') {
      it.return = () => {
        log.returnCalls += 1;
        returned = true;
        return /** @type {Promise<IteratorResult<unknown>>} */ (Reflect.apply(rawReturn, raw, []));
      };
    }
    return it;
  },
});

/**
 * Z1: a native async generator; records its `finally`. Queues next() and
 * return() natively.
 *
 * @param {{ values?: unknown[] }} [options]
 * @returns {ZooModel}
 */
export const asyncGenerator = ({ values = [1, 2, 3] } = {}) => {
  const log = newLog();
  const iterable = instrumented(() => (async function * () {
    log.entered = true;
    try {
      yield * values;
    } finally {
      log.finallyRan = true;
    }
  })(), log);
  return { iterable, log };
};

/**
 * Z2 (and Z9 with `endless`): hand-written, FIFO like a native request queue
 * (each step settles after the one before it), lenient after done.
 * `returnKind` makes it Z12 (`badReturn`) or Z13 (`noReturn`).
 *
 * @param {{ values?: unknown[], endless?: boolean, returnKind?: 'ok' | 'reject' | 'syncThrow' | 'nonObject' | 'none' }} [options]
 * @returns {ZooModel}
 */
export const queuing = ({ endless = false, returnKind = 'ok', values = [1, 2, 3] } = {}) => {
  const log = newLog();
  const iterable = instrumented(() => {
    let index = 0;
    /** @type {Promise<unknown>} */
    let tail = Promise.resolve();
    /** @type {RawIterator} */
    const raw = {
      next () {
        const i = index++;
        const step = tail.then(async () => {
          await hops(1);
          if (!endless && i >= values.length) return { done: true, value: undefined };
          return { done: false, value: endless ? i : values[i] };
        });
        tail = step;
        return step;
      },
    };
    if (returnKind !== 'none') {
      raw.return = () => {
        if (returnKind === 'syncThrow') throw new Error('zoo: return() threw');
        if (returnKind === 'reject') return Promise.reject(new Error('zoo: return() rejected'));
        return Promise.resolve(returnKind === 'nonObject' ? 7 : { done: true, value: undefined });
      };
    }
    return raw;
  }, log);
  return { iterable, log };
};

/** @type {(options?: { values?: unknown[] }) => ZooModel} Z9 */
export const endless = ({ values } = {}) => queuing({ endless: true, ...(values ? { values } : {}) });
/** @type {(options?: { values?: unknown[], kind?: 'reject' | 'syncThrow' | 'nonObject' }) => ZooModel} Z12 */
export const badReturn = ({ kind = 'reject', values } = {}) => queuing({ returnKind: kind, ...(values ? { values } : {}) });
/** @type {(options?: { values?: unknown[] }) => ZooModel} Z13 */
export const noReturn = ({ values } = {}) => queuing({ returnKind: 'none', ...(values ? { values } : {}) });

/**
 * Z3: a NON-queuing cursor paginator. The page is read when next() is
 * called and the cursor moves when it settles, so an overlapping next()
 * re-serves the current page. Its Symbol.asyncIterator returns the same
 * iterator every time, so returning one instance from several callbacks is
 * Z5 (`shared`).
 *
 * @param {{ values?: unknown[] }} [options]
 * @returns {ZooModel}
 */
export const nonQueuing = ({ values = [1, 2, 3] } = {}) => {
  const log = newLog();
  let cursor = 0;
  /** @type {RawIterator} */
  const raw = {
    next: async () => {
      const page = cursor;
      await hops(1);
      cursor = page + 1;
      return page < values.length ? { done: false, value: values[page] } : { done: true, value: undefined };
    },
    'return': async () => ({ done: true, value: undefined }),
  };
  const opened = instrumented(() => raw, log);
  /** @type {AsyncIterator<unknown> | undefined} */
  let single;
  /** @type {AsyncIterable<unknown>} */
  const iterable = {
    [Symbol.asyncIterator] () {
      single ??= opened[Symbol.asyncIterator]();
      return single;
    },
  };
  return { iterable, log };
};

/** @type {(options?: { values?: unknown[] }) => ZooModel} Z5: one paginator for several callbacks */
export const shared = (options) => nonQueuing(options);

/**
 * Z4: next() promises settle in reverse call order (the k-th of n
 * overlapping calls waits n - k hops); values by call index.
 *
 * @param {{ values?: unknown[] }} [options]
 * @returns {ZooModel}
 */
export const outOfOrder = ({ values = [1, 2, 3] } = {}) => {
  const log = newLog();
  const iterable = instrumented(() => {
    let index = 0;
    return {
      next: async () => {
        const i = index++;
        await hops(Math.max(1, 2 * (values.length + 1 - i)));
        return i < values.length ? { done: false, value: values[i] } : { done: true, value: undefined };
      },
      'return': async () => ({ done: true, value: undefined }),
    };
  }, log);
  return { iterable, log };
};

/**
 * Z6: a callback result that is a running iterator AND a thenable: `then`
 * resolves to `resolution` (delivered as data) or rejects.
 *
 * @param {{ values?: unknown[], settles?: 'data' | 'reject' }} [options]
 * @returns {ZooModel & { resolution: string }}
 */
export const thenable = ({ settles = 'data', values = [1, 2, 3] } = {}) => {
  const { iterable: inner, log } = queuing({ values });
  const iterator = /** @type {AsyncIterator<unknown> & Record<string, unknown>} */ (inner[Symbol.asyncIterator]());
  const resolution = 'thenable-resolution';
  iterator['then'] = (/** @type {(value: unknown) => void} */ resolve, /** @type {(err: Error) => void} */ reject) => {
    if (settles === 'reject') reject(new Error('zoo: then rejected'));
    else resolve(resolution);
  };
  return { iterable: /** @type {AsyncIterable<unknown>} */ (/** @type {unknown} */ (iterator)), log, resolution };
};

/**
 * Z7: a valid queuing iterator, and its results, behind Proxies whose
 * non-[[Get]] traps throw: for-await only ever uses [[Get]] and Call.
 *
 * @param {{ values?: unknown[] }} [options]
 * @returns {ZooModel}
 */
export const hostile = ({ values } = {}) => {
  /** @type {ProxyHandler<object>} */
  const traps = {
    defineProperty () { throw new Error('zoo: defineProperty trap'); },
    getOwnPropertyDescriptor () { throw new Error('zoo: getOwnPropertyDescriptor trap'); },
    getPrototypeOf () { throw new Error('zoo: getPrototypeOf trap'); },
    has () { throw new Error('zoo: has trap'); },
    ownKeys () { throw new Error('zoo: ownKeys trap'); },
  };
  const { iterable: inner, log } = queuing(values ? { values } : {});
  const iterable = new Proxy({
    [Symbol.asyncIterator] () {
      const it = /** @type {AsyncIterator<unknown>} */ (inner[Symbol.asyncIterator]());
      return new Proxy({
        next: () => it.next().then(result => new Proxy(result, traps)),
        'return': () => /** @type {() => unknown} */ (it.return)(),
      }, traps);
    },
  }, traps);
  return { iterable: /** @type {AsyncIterable<unknown>} */ (iterable), log };
};

/**
 * Z8: a native generator that yields `values`, then blocks in next() until
 * `signal` aborts (forever without one) — a `tail -f`.
 *
 * @param {{ values?: unknown[], signal?: AbortSignal }} [options]
 * @returns {ZooModel}
 */
export const blocked = ({ signal, values = [1, 2] } = {}) => {
  const log = newLog();
  const iterable = instrumented(() => (async function * () {
    log.entered = true;
    try {
      yield * values;
      await new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    } finally {
      log.finallyRan = true;
    }
  })(), log);
  return { iterable, log };
};

/**
 * Z11: a non-re-readable queue: next() takes its item at call time, so an
 * item pulled but never delivered is gone (`log.taken`).
 *
 * @param {{ values?: unknown[] }} [options]
 * @returns {ZooModel & { taken: unknown[] }}
 */
export const oneShotQueue = ({ values = [1, 2, 3] } = {}) => {
  const log = newLog();
  /** @type {unknown[]} */
  const taken = [];
  const queue = [...values];
  const iterable = instrumented(() => ({
    next: async () => {
      if (queue.length === 0) return { done: true, value: undefined };
      const value = queue.shift();
      taken.push(value);
      await hops(1);
      return { done: false, value };
    },
    'return': async () => ({ done: true, value: undefined }),
  }), log);
  return { iterable, log, taken };
};

/**
 * A FIFO lock for Z10.
 *
 * @returns {{ acquire: () => Promise<() => void> }}
 */
export const makeLock = () => {
  /** @type {Promise<void>} */
  let tail = Promise.resolve();
  return {
    acquire: async () => {
      const previous = tail;
      /** @type {PromiseWithResolvers<void>} */
      const held = Promise.withResolvers();
      tail = held.promise;
      await previous;
      return held.resolve;
    },
  };
};

/**
 * Z10: a native generator that takes a shared lock after `wait` hops and
 * holds it across its yields, releasing it in `finally`.
 *
 * @param {{ lock: { acquire: () => Promise<() => void> }, values?: unknown[], wait?: number }} options
 * @returns {ZooModel}
 */
export const lockHolding = ({ lock, values = ['a', 'b'], wait = 0 }) => {
  const log = newLog();
  const iterable = instrumented(() => (async function * () {
    log.entered = true;
    await hops(wait);
    const release = await lock.acquire();
    try {
      yield * values;
    } finally {
      log.finallyRan = true;
      release();
    }
  })(), log);
  return { iterable, log };
};
