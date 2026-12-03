import { isInstanceOf } from './type-checks.js';

/**
 * @template T
 * @param {Iterable<T> | T[]} input
 * @returns {AsyncIterable<T>}
 */
export async function * makeIterableAsync (input) {
  for (const value of input) {
    yield value;
  }
}

/**
 * Removes the last occurrence of `value`, in place.
 *
 * @template T
 * @param {T[]} list
 * @param {T} value
 * @returns {number} the index `value` was removed from, or -1 if it was absent
 */
export function arrayDeleteLastInPlace (list, value) {
  const index = list.lastIndexOf(value);
  if (index === -1) return index;
  // The ends without splice: pop() and shift() keep the backing store (shift
  // trims it from the left) and allocate no result array.
  if (index === list.length - 1) {
    list.pop();
  } else if (index === 0) {
    list.shift();
  } else {
    list.splice(index, 1);
  }
  return index;
}

/**
 * Coerces a `throw`n value into an `Error`. Non-`Error` values
 * (`throw 42`, `throw 'oops'`, etc.) become a fresh `Error(defaultMessage)`
 * with the original value preserved on `.cause` for debuggability.
 *
 * A nullish thrown value (`throw undefined`, a bare `Promise.reject()`) carries
 * no information worth preserving, so `.cause` is left unset rather than
 * attached as `cause: undefined` — the latter shows up as `[cause]: undefined`
 * noise in `util.inspect` / structured loggers.
 *
 * Total — never throws (a throw inside a catch-envelope handler would reject
 * the slot): a value whose brand check throws (revoked Proxy, throwing
 * getPrototypeOf trap) is wrapped as `cause` like any other non-Error.
 * Pinned in test/hostile-results.spec.js.
 *
 * @param {unknown} err
 * @param {string} defaultMessage
 * @returns {Error}
 */
export function normalizeError (err, defaultMessage) {
  if (isInstanceOf(err, Error)) return err;
  // eslint-disable-next-line unicorn/no-null -- `== null` is the nullish guard: skip `cause` for both `throw undefined` and `throw null`
  return err == null
    ? new Error(defaultMessage)
    : new Error(defaultMessage, { cause: err });
}
