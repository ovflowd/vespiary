/**
 * Just enough of node-semver's ranges to read the Node.js security working
 * group's `vulnerable` and `patched` fields: `||`, space-separated
 * comparators, `^`, `~`, `>=`, `<=`, `>`, `<`, `=`, x-ranges (`24.x`) and
 * partial versions (`<= 10`). Prerelease tags are ignored.
 */

/** @typedef {[number, number, number]} Triple */
/** @typedef {{ op: '<' | '<=' | '>' | '>=' | '=', version: Triple }} Comparator */

/**
 * The numbers of a version, or null when it is none.
 *
 * @param {string} text - Such as `v24.12.0` or `24.12.0-1`
 * @returns {Triple | null} Major, minor and patch
 */
const parseVersion = text => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(text.trim());

  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
};

/**
 * Orders two versions.
 *
 * @param {Triple} a - One version
 * @param {Triple} b - The other
 * @returns {number} Negative when a is older, 0 when equal, positive when newer
 */
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/**
 * The given parts of a partial version, `x` and `*` read as missing.
 *
 * @param {string} text - Such as `24`, `24.x` or `24.1.2`
 * @returns {number[] | null} One to three numbers, or null when not a version
 */
const partsOf = text => {
  const pieces = text.replace(/^v/, '').split('-')[0]?.split('.') ?? [];

  // Every piece is read: one after an `x` can still spoil the version.
  if (
    pieces.length > 3 ||
    !pieces.every(piece => /^(\d+|[xX*])$/.test(piece))
  ) {
    return null;
  }

  const wildcard = pieces.findIndex(piece => !/^\d+$/.test(piece));
  const parts = pieces
    .slice(0, wildcard === -1 ? pieces.length : wildcard)
    .map(Number);

  return parts.length > 0 ? parts : null;
};

/**
 * The version a partial one starts at, missing parts as 0.
 *
 * @param {number[]} parts - One to three numbers
 * @returns {Triple} The version
 */
const floor = parts => [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];

/**
 * The first version past a partial one: `24` → `25.0.0`, `24.1` → `24.2.0`.
 *
 * @param {number[]} parts - One or two numbers
 * @returns {Triple} The version
 */
const ceiling = parts =>
  parts.length === 1
    ? [(parts[0] ?? 0) + 1, 0, 0]
    : [parts[0] ?? 0, (parts[1] ?? 0) + 1, 0];

/**
 * The upper bound of a caret range: the next major, or for `0.x` the next
 * minor.
 *
 * @param {number[]} parts - The parts
 * @returns {Triple} The first version out of range
 */
const caretCeiling = parts =>
  (parts[0] ?? 0) > 0 || parts.length === 1
    ? [(parts[0] ?? 0) + 1, 0, 0]
    : [0, (parts[1] ?? 0) + 1, 0];

/**
 * The comparators one token stands for.
 *
 * @param {string} token - Such as `^24.1.0`, `>=10.9.0` or `24.x`
 * @returns {Comparator[] | null} The comparators, or null when unreadable
 */
const comparatorsOf = token => {
  const [, op = '', rest = ''] = /^(\^|~|>=|<=|>|<|=)?(.*)$/.exec(token) ?? [];
  const parts = partsOf(rest);

  if (!parts) {
    return null;
  }

  const full = parts.length === 3;
  const low = floor(parts);

  switch (op) {
    case '^':
      return [
        { op: '>=', version: low },
        { op: '<', version: caretCeiling(parts) },
      ];
    case '~':
      return [
        { op: '>=', version: low },
        { op: '<', version: ceiling(parts.slice(0, 2)) },
      ];
    case '>=':
      return [{ op: '>=', version: low }];
    case '<':
      return [{ op: '<', version: low }];
    case '>':
      return [
        full
          ? { op: '>', version: low }
          : { op: '>=', version: ceiling(parts) },
      ];
    case '<=':
      return [
        full
          ? { op: '<=', version: low }
          : { op: '<', version: ceiling(parts) },
      ];
    default:
      return full
        ? [{ op: '=', version: low }]
        : [
            { op: '>=', version: low },
            { op: '<', version: ceiling(parts) },
          ];
  }
};

/**
 * Whether a version meets one comparator.
 *
 * @param {Triple} version - The version
 * @param {Comparator} comparator - The comparator
 * @returns {boolean} True when it does
 */
const meets = (version, { op, version: bound }) => {
  const order = compare(version, bound);

  switch (op) {
    case '<':
      return order < 0;
    case '<=':
      return order <= 0;
    case '>':
      return order > 0;
    case '>=':
      return order >= 0;
    default:
      return order === 0;
  }
};

/**
 * The comparator sets of a range, any of which may match; null when a part of
 * it cannot be read, so an unreadable range never claims a match.
 *
 * @param {string} range - Such as `^22.23.4 || ^24.22.1`
 * @returns {Comparator[][] | null} The sets
 */
const parseRange = range => {
  const sets = [];

  for (const alternative of range.split('||')) {
    const tokens = alternative
      .trim()
      .replaceAll(/(\^|~|>=|<=|>|<|=)\s+/g, '$1')
      .split(/\s+/)
      .filter(Boolean);
    const set = [];

    for (const token of tokens) {
      const comparators = comparatorsOf(token);

      if (!comparators) {
        return null;
      }

      set.push(...comparators);
    }

    if (set.length > 0) {
      sets.push(set);
    }
  }

  return sets;
};

/**
 * Whether a version is in a range.
 *
 * @param {string} version - Such as `24.12.0`
 * @param {string} range - Such as `22.x || 24.x`
 * @returns {boolean | null} Whether it is, or null when either is unreadable
 */
export const satisfies = (version, range) => {
  const parsed = parseVersion(version);
  const sets = parseRange(range);

  if (!parsed || !sets) {
    return null;
  }

  return sets.some(set => set.every(comparator => meets(parsed, comparator)));
};

/**
 * The lowest version a comparator set allows, from the strongest of its lower
 * bounds.
 *
 * @param {Comparator[]} set - The set
 * @returns {Triple | undefined} The version, or undefined when the set has no
 * lower bound or allows nothing from it
 */
const lowestOf = set => {
  const low = set
    .filter(({ op }) => op === '>=' || op === '>' || op === '=')
    .map(
      ({ op, version: [major, minor, patch] }) =>
        /** @type {Triple} */ ([major, minor, op === '>' ? patch + 1 : patch])
    )
    .toSorted(compare)
    .at(-1);

  return low && set.every(comparator => meets(low, comparator))
    ? low
    : undefined;
};

/**
 * Orders the readable floors of the alternative comparator sets.
 * @param {Comparator[][]} sets - Parsed alternatives
 * @returns {Triple[]} The floors in ascending order
 */
const orderedFloors = sets =>
  sets
    .map(lowestOf)
    .filter(low => low !== undefined)
    .toSorted(compare);

/**
 * The lowest version of a range in a version's major line, from its comparator
 * sets' lower bounds: where a `patched` range says the line is fixed.
 *
 * @param {string} version - The installed version
 * @param {string} range - Such as `^22.23.4 || ^24.22.1`
 * @returns {string | null} Such as `24.22.1`, or null when none is in the line
 */
export const lowestInLine = (version, range) => {
  const parsed = parseVersion(version);
  const sets = parseRange(range);

  if (!parsed || !sets) {
    return null;
  }

  const matching = orderedFloors(sets).find(bound => bound[0] === parsed[0]);

  return matching ? matching.join('.') : null;
};

/**
 * Where a `patched` range fixes a version whose own major line has no fix,
 * as for an end-of-life odd line: the lowest fixed version newer than it,
 * else the fix of the newest line, which a move to that line gets.
 *
 * @param {string} version - The installed version
 * @param {string} range - Such as `^22.23.4 || ^24.22.1`
 * @returns {string | null} Such as `24.22.1`, or null when the range has no
 * lower bound
 */
export const fixInAnotherLine = (version, range) => {
  const parsed = parseVersion(version);
  const sets = parseRange(range);

  if (!parsed || !sets) {
    return null;
  }

  const floors = orderedFloors(sets);
  const newer = floors.find(low => compare(low, parsed) > 0);
  const fix = newer ?? floors.at(-1);

  return fix ? fix.join('.') : null;
};
