/**
 * @param {string} refs - Git's symbolic and resolved refs
 * @param {string} destination - Full destination ref
 * @param {(ref: string) => boolean} isProtected - Matches protected branch refs
 * @returns {{ expected: string; error: string | null; protectedRefs: Set<string>; protectedTip: boolean; }}
 * The expected tip, protected refs, and any discovery error.
 */
export const inspectTips = (refs, destination, isProtected) => {
  const protectedTips = new Set();
  const protectedRefs = new Set();
  let error = null;
  let expected = '';
  for (const line of refs.split('\n')) {
    const [value, name] = line.split('\t');
    if (name === 'HEAD' || (name && isProtected(name))) {
      protectedTips.add(value);
      protectedRefs.add(line);
    }
    if (name !== destination) {
      continue;
    }
    if (value.startsWith('ref: ')) {
      error = 'push skipped: symbolic remote branch';
      continue;
    }
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) || expected) {
      error = 'push skipped: ambiguous remote branch';
    }
    expected = value;
  }
  return {
    expected,
    error,
    protectedRefs,
    protectedTip: protectedTips.has(expected),
  };
};

/** @param {Set<string>} refs - Protected advertisement
 * @param {string} name - Exact ref
 * @returns {string[]} Symbolic and resolved values */
const values = (refs, name) =>
  [...refs]
    .filter(line => line.endsWith(`\t${name}`))
    .map(line => line.split('\t')[0]);

/** HEAD must mirror its unchanged symbolic target on both reads. No other
 * symbolic ref, addition, deletion or ambiguous value can be a landing.
 * @param {Set<string>} before - Original protected refs
 * @param {Set<string>} after - New protected refs
 * @param {Set<string>} names - Changed names
 * @returns {{ref:string,old:string,tip:string}[]|null} Exact base transitions */
export function transitions(before, after, names) {
  const head = values(before, 'HEAD');
  const target = head.find(value => value.startsWith('ref: '))?.slice(5);
  if (!target || head.length !== 2 || names.has('HEAD') !== names.has(target)) {
    return null;
  }
  const moves = [];
  for (const ref of names) {
    if (ref === 'HEAD') {
      continue;
    }
    const old = singleTip(before, ref);
    const tip = singleTip(after, ref);
    if (!old || !tip) {
      return null;
    }
    if (
      ref === target &&
      (!head.includes(old) ||
        !after.has(`ref: ${target}\tHEAD`) ||
        !after.has(`${tip}\tHEAD`) ||
        values(after, 'HEAD').length !== 2)
    ) {
      return null;
    }
    moves.push({ ref, old, tip });
  }
  return moves.length ? moves : null;
}

/** @param {Set<string>} protectedRefs - Original advertisement
 * @param {Set<string>} updated - Second advertisement
 * @param {Set<string>} names - Changed refs
 * @returns {string} Ref names with both observed IDs */
export function describeChanges(protectedRefs, updated, names) {
  const details = [...names].map(name => {
    const old = values(protectedRefs, name);
    const tip = values(updated, name);
    return `${name} (${old.join(', ') || 'absent'} -> ${tip.join(', ') || 'absent'})`;
  });
  return `protected refs changed: ${details.join(', ')}`;
}
/** @param {Set<string>} refs - Protected advertisement
 * @param {string} ref - Exact branch
 * @returns {string|undefined} One unambiguous commit ID */
function singleTip(refs, ref) {
  const tips = values(refs, ref);
  return tips.length === 1 && /^[a-f0-9]{40}$/.test(tips[0])
    ? tips[0]
    : undefined;
}
