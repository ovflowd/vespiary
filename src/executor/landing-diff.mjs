/** @import {Run} from './conflict-hunks.mjs' */
/** @import {Edit,Region,File,Change,Changes} from './types.d.ts' */

/** Without attributes, no rule of the repository can hide or join lines. */
export const NO_ATTRIBUTES = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** Mode of a file that a version does not have. */
export const ABSENT = '000000';

/** Comparing more lines than this in one stretch would hold up the process. */
const MAX_LINES = 10_000;

/** Git marks ordinary files with the 100 prefix regardless of executable bits.
 * @param {string} mode - File mode
 * @returns {boolean} True for either executable or nonexecutable ordinary files.
 */
const isRegular = mode => mode.startsWith('100');

/** Invalid UTF-8 becomes this character, so different bytes would look the same.
 * @param {string} text - Decoded Git output
 * @returns {boolean}
 * True when a replacement character makes byte-for-byte comparison unreliable.
 */
const lossy = text => text.includes('\uFFFD');

/** Index changed files by path for the subsequent landing comparison.
 * @param {Run} run - Protected Git
 * @param {string} from - Commit or tree
 * @param {string} to - Commit or tree
 * @returns {Promise<Changes>} Every file that differs */
export async function changes(run, from, to) {
  if (from === to) {
    return new Map();
  }
  const args = ['-r', '-z', '--raw', '--no-abbrev', '--no-renames'];
  const out = await run(['diff-tree', ...args, from, to]);
  const fields = out.split('\0');
  /** @type {Changes} */
  const found = new Map();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [old, mode, was, blob] = fields[i].slice(1).split(' ');
    found.set(fields[i + 1], {
      before: { mode: old, blob: was },
      after: { mode, blob },
    });
  }
  return found;
}

/** Group consecutive additions and deletions in the original line coordinates.
 * @param {string} hunk - Part of a patch after its first `@@`
 * @returns {Edit[]} What it changes, without the lines around it */
const hunkEdits = hunk => {
  const [header, ...lines] = hunk.split('\n');
  const [, first, size] = /^-(\d+)(?:,(\d+))? /.exec(header) ?? [];
  // Git counts lines from 1, but those of an empty file from 0.
  let at = Number(first) - (size === '0' ? 0 : 1);
  /** @type {Edit[]} */
  const found = [];
  /** @type {string[]|undefined} */
  let side;
  for (const line of lines) {
    const [kind] = line;
    if (kind === '\\') {
      // A last line without a newline differs from the same line with one.
      side?.push(`${side.pop()}\n`);
    } else if (kind === '-' || kind === '+') {
      if (!side) {
        found.push({ from: at, to: at, removed: [], added: [] });
      }
      const edit = /** @type {Edit} */ (found.at(-1));
      side = kind === '-' ? edit.removed : edit.added;
      side.push(line.slice(1));
      at += Number(kind === '-');
      edit.to = at;
    } else {
      side = undefined;
      at++;
    }
  }
  return found;
};

/** Read a zero-context diff so unchanged lines separate edits.
 * @param {Run} run - Protected Git
 * @param {string} from - Commit or tree
 * @param {string} to - Commit or tree
 * @param {string} path - One file
 * @returns {Promise<Edit[]|undefined>} Unknown unless it is all text */
const edits = async (run, from, to, path) => {
  const out = await run([
    '--literal-pathspecs',
    `--attr-source=${NO_ATTRIBUTES}`,
    'diff-tree',
    '-r',
    '-p',
    // Unique lines show best what belongs together. A line that fits in several
    // places goes to the last one. Without any context Git skips the end of the
    // file and may pick an earlier one.
    '--patience',
    '--no-indent-heuristic',
    '-U1',
    '--no-renames',
    '--no-ext-diff',
    from,
    to,
    '--',
    path,
  ]);
  const [, ...hunks] = out.split('\n@@ ');
  if (!hunks.length || lossy(out)) {
    return;
  }
  return hunks.flatMap(hunkEdits);
};

/** Join the edits of both sides where they touch.
 * @param {Edit[]} reviewed - What the review showed
 * @param {Edit[]} target - What the target did since the review started
 * @returns {Region[]} In order, with unchanged lines between them */
const regionsOf = (reviewed, target) => {
  const all = [
    ...reviewed.map(edit => ({
      side: /** @type {const} */ ('reviewed'),
      edit,
    })),
    ...target.map(edit => ({ side: /** @type {const} */ ('target'), edit })),
  ].toSorted((a, b) => a.edit.from - b.edit.from);
  /** @type {Region[]} */
  const regions = [];
  for (const { side, edit } of all) {
    let region = regions.at(-1);
    if (!region || edit.from > region.to) {
      region = { from: edit.from, to: edit.to, reviewed: [], target: [] };
      regions.push(region);
    }
    region.to = Math.max(region.to, edit.to);
    region[side].push(edit);
  }
  return regions;
};

/** Mark unchanged lines so a landing cannot overwrite them unnoticed.
 * @param {Region} region - Changed stretch
 * @returns {(string|undefined)[]} The target's lines there. Undefined stands for a line it still has from before the review */
const targetLines = ({ from, to, target }) => {
  let at = from;
  const parts = target.map(edit => {
    const older = Array.from({ length: edit.from - at }, () => undefined);
    at = edit.to;
    return [...older, ...edit.added];
  });
  return [...parts.flat(), ...Array.from({ length: to - at }, () => undefined)];
};

/** Whether a landing leaves exactly the reviewed lines in one stretch, next to
 * all that the target added there. Each reviewed line must land or already be
 * on the target, in the reviewed order, and nothing else may land.
 * @param {Region} region - Changed stretch
 * @param {(string|undefined)[]} lines - The target's lines there
 * @param {Edit[]} landing - Edits of these lines, counted from the first
 * @returns {boolean}
 * False when the approved lines cannot be identified unambiguously.
 */
const completes = ({ reviewed }, lines, landing) => {
  const wanted = reviewed.flatMap(edit => edit.added);
  // A line can occur more than once, so follow every way to assign them. An
  // entry of `done` tells whether the lines before it can all be accounted for.
  const done = new Uint8Array(wanted.length + 1);
  done[0] = 1;
  let low = 0;
  let high = 0;
  /** @param {string} text - Next line of the result
   * @param {boolean} lands - Whether the landing adds it, or the target has it */
  const next = (text, lands) => {
    high = Math.min(high + 1, wanted.length);
    for (let n = high; n >= low; n--) {
      const matched = n > 0 && done[n - 1] && wanted[n - 1] === text;
      done[n] = Number(matched || (!lands && done[n]));
    }
    low += Number(lands);
  };
  let at = 0;
  /**
   * @param {number} until - End of the lines that stay as the target has them
   * @returns {boolean}
   * Whether the unchanged stretch fits before the next reviewed line.
   */
  const keep = until => {
    for (; at < until; at++) {
      const text = lines[at];
      // The review removed every older line that is left in a changed stretch.
      if (text === undefined || high - low > MAX_LINES) {
        return false;
      }
      next(text, false);
    }
    return true;
  };
  for (const { from, to, added } of landing) {
    if (!keep(from)) {
      return false;
    }
    for (const text of added) {
      next(text, true);
    }
    if (lines.slice(from, to).some(text => text !== undefined)) {
      return false;
    }
    at = to;
  }
  return keep(lines.length) && done[wanted.length] === 1;
};

/** Count repeated lines when checking for text that only moved.
 * @param {string[]} lines - Text
 * @returns {(text:string)=>number} How often a line occurs in it */
const counter = lines => {
  const found = Map.groupBy(lines, text => text);
  return text => found.get(text)?.length ?? 0;
};

/** Whether the review removes a line from the whole file, but the target only
 * moved it. It left the reviewed place, yet the file still has it.
 * @param {Run} run - Protected Git
 * @param {string} blob - File from before the review
 * @param {Edit[][]} edited - What the review showed, what the target did and what lands
 * @returns {Promise<boolean>}
 * True when removing the reviewed line would also remove a move made on the target.
 */
const keepsMoved = async (run, blob, [reviewed, target, landing]) => {
  const gone = new Set(
    target.flatMap(edit => edit.removed.map((_, i) => edit.from + i))
  );
  const both = reviewed.flatMap(edit =>
    edit.removed.filter((_, i) => gone.has(edit.from + i))
  );
  if (!both.length) {
    return false;
  }
  const old = await run(['cat-file', 'blob', blob]);
  const before = counter(old.split('\n'));
  const removed = counter(reviewed.flatMap(edit => edit.removed));
  const shown = counter(reviewed.flatMap(edit => edit.added));
  const known = counter([...target, ...landing].flatMap(edit => edit.added));
  return both.some(
    text => known(text) > shown(text) && removed(text) >= before(text)
  );
};

/** Match landing edits to the corresponding regions after target shifts.
 * @param {Edit[]} reviewed - Reviewed change
 * @param {Edit[]} target - What the target did since the review started
 * @param {Edit[]} landing - What lands, counted in lines of the target
 * @returns {boolean} Whether the landing completes the reviewed change */
const sameLines = (reviewed, target, landing) => {
  let shift = 0;
  let used = 0;
  for (const region of regionsOf(reviewed, target)) {
    const lines = targetLines(region);
    const first = region.from + shift;
    const inside = [];
    while (
      landing[used]?.from >= first &&
      landing[used].to <= first + lines.length
    ) {
      const { from, to, ...edit } = landing[used++];
      inside.push({ ...edit, from: from - first, to: to - first });
    }
    if (!completes(region, lines, inside)) {
      return false;
    }
    shift += lines.length - (region.to - region.from);
  }
  return used === landing.length;
};

/** Compare both the file contents and the mode.
 * @param {File} a - One version
 * @param {File} b - Another version
 * @returns {boolean} False for a mode-only change as well as a content change.
 */
const equal = (a, b) => a.mode === b.mode && a.blob === b.blob;

/** Keep the target mode unless the reviewed change explicitly replaced it.
 * @param {Change} reviewed - Reviewed change
 * @param {Change} target - What the target did since the review started
 * @returns {string|undefined} Mode of the complete change, unknown unless all versions are regular files */
const finalMode = ({ before, after }, target) => {
  const now = target.after.mode;
  if (before.mode === ABSENT) {
    return after.mode === now && isRegular(now) ? now : undefined;
  }
  if (![before.mode, after.mode, now].every(isRegular)) {
    return;
  }
  return after.mode === before.mode ? now : after.mode;
};

/** Compare one file without looking at its lines.
 * @param {Change|undefined} reviewed - Reviewed change
 * @param {Change|undefined} target - What the target did since the review started
 * @param {Change|undefined} lands - What lands
 * @returns {boolean|undefined} Whether it lands as reviewed, unknown if only its lines can tell */
const landsWhole = (reviewed, target, lands) => {
  if (!reviewed) {
    return !lands;
  }
  if (!target) {
    return Boolean(lands && equal(lands.after, reviewed.after));
  }
  if (!lands && equal(target.after, reviewed.after)) {
    return true;
  }
  // The review may have shown a new file as a renamed one with fewer lines, so
  // lines that only the target has could be ones it should remove.
  const isNew = reviewed.before.mode === ABSENT;
  if (isNew && !equal((lands ?? target).after, reviewed.after)) {
    return false;
  }
};

/** Whether one file lands exactly as reviewed. A part of the change may be
 * missing only if the target has the same lines in the same place by now.
 * @param {Run} run - Protected Git
 * @param {{base:string,head:string,fork:string,result:string}} landing - Target, reviewed range and what lands
 * @param {{reviewed:Changes,target:Changes,landing:Changes}} changed - Files that differ between them
 * @param {string} path - File
 * @returns {Promise<boolean>} False if in doubt */
export async function landsAsReviewed(run, landing, changed, path) {
  const { base, head, fork, result } = landing;
  const reviewed = changed.reviewed.get(path);
  const target = changed.target.get(path);
  const lands = changed.landing.get(path);
  // The target could have moved such a file to a name that looks the same.
  const unclear = lossy(path) && [...changed.target.keys()].some(lossy);
  const whole = !unclear && landsWhole(reviewed, target, lands);
  if (whole !== undefined || !reviewed || !target) {
    return whole === true;
  }
  const mode = finalMode(reviewed, target);
  if (!mode || mode !== (lands ?? target).after.mode) {
    return false;
  }
  /** @type {Edit[][]} */
  const sides = [];
  for (const [change, from, to] of /** @type {const} */ ([
    [reviewed, fork, head],
    [target, fork, base],
    [lands, base, result],
  ])) {
    /** @type {Edit[]|undefined} */
    let lines = [];
    if (change && change.before.blob !== change.after.blob) {
      lines = await edits(run, from, to, path);
    }
    if (!lines) {
      return false;
    }
    sides.push(lines);
  }
  const [shown, known, added] = sides;
  if (!sameLines(shown, known, added)) {
    return false;
  }
  const kept = await keepsMoved(run, reviewed.before.blob, sides);
  return !kept;
}
