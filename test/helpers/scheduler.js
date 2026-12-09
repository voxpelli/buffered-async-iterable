// Deterministic scheduler for the differential order check
// (test/differential.spec.js). Every foreign async operation the library
// awaits is a labelled deferred kept in `pending`; a seeded PRNG decides which
// settle, in what batches, and how many microtask turns pass in between. No
// timers: two builds driven by the same seed see the same schedule for as long
// as they make the same foreign calls, so any divergence in their traces is a
// real ordering or timing difference.

/**
 * mulberry32: a small, fast, seeded PRNG.
 *
 * @param {number} seed
 * @returns {() => number} uniform in [0, 1)
 */
function mulberry32 (seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D_2B_79_F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * @typedef Task
 * @property {string} label
 * @property {number} weight relative chance of being picked when settleable
 * @property {() => boolean} settleable
 * @property {() => void} settle runs the task's predetermined outcome
 */

/**
 * @typedef Scheduler
 * @property {() => number} random
 * @property {(n: number) => number} int uniform integer in [0, n)
 * @property {<V>(list: readonly V[]) => V} pick
 * @property {string[]} trace
 * @property {(event: string) => void} record
 * @property {Task[]} pending
 * @property {<V>(label: string, outcome: (resolve: (value: V) => void, reject: (reason: unknown) => void) => void, options?: { weight?: number, settleable?: () => boolean }) => Promise<V>} task registers a deferred; `outcome` runs when the scheduler settles it
 * @property {() => Task[]} settleable
 * @property {(k: number) => number} settleBatch settles up to `k` settleable tasks synchronously, in one batch; returns how many
 * @property {(turns: number) => Promise<void>} microtasks
 * @property {() => void} close stops recording: late events are ignored
 */

/**
 * Lets `turns` microtask turns pass, never a macrotask.
 *
 * @param {number} turns
 * @returns {Promise<void>}
 */
async function microtasks (turns) {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

/**
 * @param {number} seed
 * @returns {Scheduler}
 */
export function createScheduler (seed) {
  const random = mulberry32(seed);
  /** @type {string[]} */
  const trace = [];
  /** @type {Task[]} */
  const pending = [];
  let closed = false;

  /**
   * @param {number} n
   * @returns {number}
   */
  const int = (n) => Math.floor(random() * n);

  /** @type {Scheduler['record']} */
  const record = (event) => {
    if (!closed) trace.push(event);
  };

  /** @type {Scheduler['task']} */
  const task = (label, outcome, options = {}) => {
    record('create ' + label);
    return new Promise((resolve, reject) => {
      pending.push({
        label,
        weight: options.weight ?? 1,
        settleable: options.settleable ?? (() => true),
        settle: () => outcome(resolve, reject),
      });
    });
  };

  const settleable = () => pending.filter(item => item.settleable());

  /**
   * @param {Task[]} candidates
   * @returns {Task}
   */
  const weightedPick = (candidates) => {
    const total = candidates.reduce((sum, item) => sum + item.weight, 0);
    let roll = random() * total;
    for (const item of candidates) {
      roll -= item.weight;
      if (roll < 0) return item;
    }
    return /** @type {Task} */ (candidates.at(-1));
  };

  /** @type {Scheduler['settleBatch']} */
  const settleBatch = (k) => {
    let settled = 0;
    for (let i = 0; i < k; i++) {
      const candidates = settleable();
      if (candidates.length === 0) break;
      const chosen = weightedPick(candidates);
      pending.splice(pending.indexOf(chosen), 1);
      record('settle ' + chosen.label);
      chosen.settle();
      settled += 1;
    }
    return settled;
  };

  return {
    random,
    int,
    pick: (list) => /** @type {*} */ (list[int(list.length)]),
    trace,
    record,
    pending,
    task,
    settleable,
    settleBatch,
    microtasks,
    close: () => { closed = true; },
  };
}
