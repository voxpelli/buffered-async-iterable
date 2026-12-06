/**
 * Shared fast-check knobs and helpers for the property specs
 * (`test/properties*.spec.js`). One parse of the environment, one FC_PATH
 * scope guard for the whole mocha process.
 *
 * Replaying a counterexample: `FC_PATH` encodes a walk through ONE
 * property's generation/shrink tree, so replay MUST be scoped to the
 * failing test (enforced by fcAssert):
 *
 *     FC_SEED=<seed> FC_PATH=<path> npx mocha test/<file>.spec.js -g "<test name>"
 *
 * `FC_SEED` alone is safe to apply globally. `FC_NUM_RUNS` (default 100)
 * sets the per-property run count for deep local sweeps. Invalid values
 * throw loudly: fast-check silently runs ZERO cases on `numRuns: 0/NaN`,
 * which would turn the suite into a green no-op.
 *
 * Hang safety: each run carries a per-run fast-check `timeout` (a hanging
 * library bug becomes a reported, shrunk failure with seed/path — a bare
 * mocha timeout would lose the report), and `interruptAfterTimeLimit` +
 * `markInterruptAsFailure` bound the whole assert well under the mocha cap.
 */

import fc from 'fast-check';

/* eslint-disable n/no-process-env -- deliberate local knobs: deep sweeps and counterexample replay */
const numRunsRaw = process.env['FC_NUM_RUNS'];
const seedRaw = process.env['FC_SEED'];
const fcPathRaw = process.env['FC_PATH'];
/* eslint-enable n/no-process-env */

// '' counts as unset (e.g. a shell script exporting an empty FC_PATH),
// matching FC_SEED / FC_NUM_RUNS below — a present-but-empty value would
// otherwise be handed to fast-check as a replay path AND trip the
// single-test replay guard in fcAssert.
const fcPath = (fcPathRaw === undefined || fcPathRaw === '') ? undefined : fcPathRaw;

export const numRuns = (numRunsRaw === undefined || numRunsRaw === '') ? 100 : Number(numRunsRaw);
if (!Number.isSafeInteger(numRuns) || numRuns <= 0) {
  throw new Error(`Invalid FC_NUM_RUNS: ${JSON.stringify(numRunsRaw)} — fast-check silently runs zero cases on 0/NaN, so bad values must fail loudly`);
}
const seed = (seedRaw === undefined || seedRaw === '') ? undefined : Number(seedRaw);
if (seed !== undefined && !Number.isSafeInteger(seed)) {
  throw new Error(`Invalid FC_SEED: ${JSON.stringify(seedRaw)} (fast-check seeds are integers, negative included)`);
}

/**
 * The wall-clock budget for a property file whose slowest property costs
 * about `msPerRun` per run (measure it under c8 and leave headroom): the
 * mocha timeout, and the fast-check params whose whole-assert backstop sits
 * safely inside it so the report is never lost — an interrupted (starved)
 * assert fails loudly rather than passing green on too few runs.
 *
 * @param {number} msPerRun
 * @returns {{ mochaTimeoutMs: number, fcParams: fc.Parameters<unknown> }}
 */
export function propertyBudget (msPerRun) {
  const mochaTimeoutMs = Math.max(30_000, Math.ceil(numRuns * msPerRun) + 10_000);
  return {
    fcParams: {
      numRuns,
      // Per-run cap: a hanging predicate becomes a reported, shrunk failure
      // (seed/path intact) instead of a bare mocha timeout losing the
      // report. Sources are timer-free, so a legitimate run is orders of
      // magnitude faster; each hanging SHRINK candidate also costs this.
      timeout: 5_000,
      interruptAfterTimeLimit: mochaTimeoutMs - 10_000,
      markInterruptAsFailure: true,
      ...(seed !== undefined ? { seed } : {}),
      ...(fcPath !== undefined ? { path: fcPath } : {}),
    },
    mochaTimeoutMs,
  };
}

let fcAssertCalls = 0;

/**
 * fc.assert with the given params, enforcing FC_PATH's one-property scope:
 * a shrink path replayed against a property with a different arbitrary tree
 * either hard-throws or silently walks meaningless cases.
 *
 * @param {fc.IAsyncPropertyWithHooks<*>} property
 * @param {fc.Parameters<unknown>} fcParams
 * @returns {Promise<void>}
 */
export async function fcAssert (property, fcParams) {
  fcAssertCalls += 1;
  if (fcPath !== undefined && fcAssertCalls > 1) {
    throw new Error('FC_PATH is only meaningful for the property that produced it — scope the replay with: npx mocha test/<file>.spec.js -g "<failing test name>"');
  }
  await fc.assert(property, fcParams);
}

/**
 * Vacuity gate: a conditional oracle branch that never fires asserts
 * nothing, so every named counter must be non-zero across a run set. Gated
 * on numRuns >= 100 so tiny replay runs don't trip it, and off under
 * FC_PATH: a replay walks one counterexample, whatever FC_NUM_RUNS says.
 *
 * @param {Record<string, number>} counters
 * @returns {void}
 */
export function assertNotVacuous (counters) {
  if (fcPath !== undefined || numRuns < 100) return;
  const unfired = Object.entries(counters).filter(([, count]) => count === 0);
  if (unfired.length > 0) {
    throw new Error(`vacuous run: oracle branch(es) never fired: ${unfired.map(([name]) => name).join(', ')} (all: ${JSON.stringify(counters)})`);
  }
}

/** @typedef {{ rejected: false, result: IteratorResult<unknown, unknown> } | { rejected: true, reason: unknown }} PullOutcome */

/**
 * Envelope a single pull so a rejection can never escape unobserved.
 *
 * @param {AsyncIterator<unknown>} iterator
 * @returns {Promise<PullOutcome>}
 */
export function pullOutcome (iterator) {
  return settleOutcome(iterator.next());
}

/**
 * @param {Promise<IteratorResult<unknown, unknown>> | undefined} step
 * @returns {Promise<PullOutcome>}
 */
export function settleOutcome (step) {
  // eslint-disable-next-line promise/prefer-await-to-then -- two-handler envelope: a rejection must never escape unobserved, even between awaits
  return /** @type {Promise<IteratorResult<unknown, unknown>>} */ (step).then(
    result => /** @type {PullOutcome} */ ({ rejected: false, result }),
    err => /** @type {PullOutcome} */ ({ rejected: true, reason: err })
  );
}
