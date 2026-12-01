/**
 * @template Target
 * @param {Iterable<Target> | Target[]} sources the target of each in-flight item, one entry per item
 * @returns {Map<Target, number>}
 */
function countTargets (sources) {
  /** @type {Map<Target,number>} */
  const countTracker = new Map();

  for (const target of sources) {
    if (target) {
      const trackedCount = countTracker.get(target);
      countTracker.set(target, (trackedCount || 0) + 1);
    }
  }

  return countTracker;
}

/**
 * @template Target
 * @param {Iterable<Target> | Target[]} targets
 * @param {Iterable<Target> | Target[]} sources the target of each in-flight item, one entry per item
 * @returns {Target|undefined}
 */
export function findLeastTargeted (targets, sources) {
  const targetCounts = countTargets(sources);

  /** @type {number|undefined} */
  let smallestMapCount;
  /** @type {Target|undefined} */
  let leastMatched;

  for (const item of targets) {
    const targetCount = targetCounts.get(item);

    // It isn't a map target at all, so definitely one of the least used ones!
    if (targetCount === undefined) {
      return item;
    }

    // If its the first target we check or if its less targeted than the previous
    if (smallestMapCount === undefined || targetCount < smallestMapCount) {
      smallestMapCount = targetCount;
      leastMatched = item;
    }
  }

  return leastMatched;
}
