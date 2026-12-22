import { conflict } from '#core/errors.mjs';

/** @import {Run,ReplayReport} from './conflict-hunks.mjs' */

/** @param {Run} run - Protected Git
 * @param {string} from - Range start
 * @param {string} to - Range end
 * @param {string[]} [paths] - Limit to these files */
export const patch = (run, from, to, paths = []) =>
  run([
    'diff',
    '--binary',
    '--no-renames',
    '--no-textconv',
    '--no-ext-diff',
    '-U0',
    from,
    to,
    '--',
    ...paths,
  ]);
/** Keep changed bytes, modes and paths, ignoring only hunk positions and blob identifiers.
 * @param {string} diff - Zero context patch */
export const patchKey = diff =>
  diff
    .replaceAll(/^@@ .*? @@.*$/gm, '@@')
    .replaceAll(/^index [a-f0-9]+\.\.[a-f0-9]+/gm, 'index');

/** @param {Run} run - Protected Git
 * @param {ReplayReport} report - Hunk evidence
 * @param {{base:string,head:string,fork:string}} range - Original and new range */
export async function compare(run, report, { base, head, fork }) {
  await assertReverts(run, { base, head, fork, result: 'HEAD' });
  const actual = await patch(run, base, 'HEAD');
  const approved = await approvedPatch(run, { base, head, fork }, actual);
  const all = await compareCommits(run, report, base);
  // A lone commit that carries the whole approved change adds no evidence.
  const commits = all.filter(c => all.length > 1 || c.approved !== approved);
  if (/^\+(?:<<<<<<<|>>>>>>>)(?: |$)/m.test(actual)) {
    throw conflict('New conflict markers');
  }
  report.equivalent =
    patchKey(approved) === patchKey(actual) && !commits.length;
  if (!actual && !report.generate) {
    await run(['reset', '--hard', base]);
  } else if (!report.equivalent && !report.generate) {
    const total = commits.reduce(
      (sum, c) => sum + c.approved.length + c.actual.length,
      approved.length + actual.length
    );
    if (total > 48000) {
      throw conflict('Replay exceeds review budget');
    }
    report.comparison = JSON.stringify({
      approved,
      actual,
      commits: commits.length ? commits : undefined,
    });
  }
  if (report.files.length) {
    // Every replayed commit lands, so the net diff could hide one from the owner.
    const view = commits.length
      ? [
          'log',
          '--reverse',
          '--patch',
          '--format=commit %h %s',
          `${base}..HEAD`,
        ]
      : ['diff', base, 'HEAD'];
    const diff = await run([...view, '--', ...report.files]);
    report.diff = diff.slice(0, 48000);
  }
  return report;
}

/** Later commits can hide what an earlier one adds, yet all of them land.
 * @param {Run} run - Protected Git
 * @param {ReplayReport} report - Reviewed commits behind the replayed ones
 * @param {string} base - Target the replay started from
 * @returns {Promise<{commit:string,approved:string,actual:string}[]>} Commits that differ from their original */
async function compareCommits(run, { applied = [] }, base) {
  if (!applied.length) {
    return [];
  }
  const range = await run(['rev-list', '--reverse', `${base}..HEAD`]);
  const replayed = range.trim().split('\n');
  if (replayed.length !== applied.length) {
    throw conflict('Replayed commits do not match the reviewed range');
  }
  const changed = [];
  for (const [index, commit] of applied.entries()) {
    const approved = await patch(run, `${commit}^`, commit);
    const actual = await patch(run, `${replayed[index]}^`, replayed[index]);
    if (patchKey(approved) !== patchKey(actual)) {
      changed.push({ commit, approved, actual });
    }
  }
  return changed;
}

/** Changed lines and modes by file, ignoring positions and blob names.
 * @param {string} diff - Zero context patch */
function changes(diff) {
  /** @type {Map<string,Set<string>>} */
  const files = new Map();
  for (const section of diff.split(/^diff --git /m).slice(1)) {
    const [name, ...lines] = section.split('\n');
    const start = lines.findIndex(s => s.startsWith('@@ '));
    const kept = lines.filter(
      (s, i) =>
        s &&
        !s.startsWith('@@ ') &&
        ((start >= 0 && i > start) || !/^(?:index|---|\+\+\+) /.test(s))
    );
    files.set(name, new Set(kept));
  }
  return files;
}

const undoesRevert =
  'Reviewed changes conflict with target. Landing them would restore a change the target removed after the work merged it';

/** An ordinary merge leaves out everything the target already had and removed.
 * This also covers binary files and repeated lines, which line sets cannot.
 * @param {Run} run - Git access
 * @param {{base:string,head:string,fork:string,result:string}} merge - Target, reviewed range and proposed content
 * @returns {Promise<boolean|undefined>} Unknown after a conflict or a repair */
async function restores(run, { base, head, fork, result }) {
  /** @param {string[]} args - Merge base */
  const merge = async (...args) => {
    const tree = await run([
      'merge-tree',
      '--write-tree',
      ...args,
      base,
      head,
    ]).catch(() => '');
    return tree.trim();
  };
  const ordinary = await merge();
  if (!ordinary) {
    return undefined;
  }
  const actual = await patch(run, base, result);
  const expected = await patch(run, base, ordinary);
  if (patchKey(actual) === patchKey(expected)) {
    return false;
  }
  const whole = await merge(`--merge-base=${fork}`);
  if (!whole) {
    return undefined;
  }
  const clean = await patch(run, base, whole);
  return patchKey(clean) === patchKey(actual) || undefined;
}

/** Work that merged the target carries the target's own commits in its range.
 * The work's own commits stay on its first-parent chain.
 * @param {Run} run - Git access
 * @param {{base:string,head:string,fork:string}} range - Target and reviewed range
 * @returns {Promise<{merged:boolean,only:boolean,own:Set<string>}>} Whether the target holds commits the work merged, whether nothing else sets the range apart from the work above them, and the work's own landed commits */
async function landedCommits(run, { base, head, fork }) {
  /** @param {string[]} args - Revision limits */
  const list = async (...args) => {
    const out = await run(['rev-list', head, `^${fork}`, ...args]);
    return new Set(out.split('\n').filter(Boolean));
  };
  const range = await list();
  const unlanded = await list(`^${base}`);
  const chain = await list('--first-parent');
  const landed = range.difference(unlanded);
  const merged = !landed.isSubsetOf(chain);
  // Everything above the target would include an unlanded parent, and leave
  // out the work's own commits that landed and were reverted.
  const parent = await run(['rev-list', '-1', fork, `^${base}`]);
  const own = landed.intersection(chain);
  const only = merged && !own.size && !parent.trim();
  return { merged, only, own };
}

/** The reviewed change. Once the work merged the target, the part that remains
 * above it also counts, provided the approval covers all of that part.
 * @param {Run} run - Git access
 * @param {{base:string,head:string,fork:string}} range - Target and reviewed range
 * @param {string} actual - Proposed patch
 * @returns {Promise<string>} The form that matches the proposal, else the whole range */
export async function approvedPatch(run, { base, head, fork }, actual) {
  const whole = await patch(run, fork, head);
  if (patchKey(whole) === patchKey(actual)) {
    return whole;
  }
  const { only } = await landedCommits(run, { base, head, fork });
  const tips = await run(['merge-base', '--all', base, head]);
  if (!only || tips.trim().includes('\n')) {
    return whole;
  }
  const rest = await patch(run, tips.trim(), head);
  return patchKey(rest) === patchKey(actual) ? rest : whole;
}

/** If the target reverted a commit the work merged, applying the range would
 * bring it back. If the work's own commits landed and were reverted, the
 * approval still asks for them.
 * @param {Run} run - Git access
 * @param {{base:string,head:string,fork:string,result:string}} merge - Target, reviewed range and proposed content */
export async function assertReverts(run, { base, head, fork, result }) {
  const { merged, only, own } = await landedCommits(run, { base, head, fork });
  if (!merged) {
    return;
  }
  const restored = await restores(run, { base, head, fork, result });
  if (restored === false) {
    return;
  }
  if (restored && only) {
    throw conflict(undoesRevert);
  }
  const names = await run([
    'diff',
    '--no-renames',
    '--name-only',
    '-z',
    base,
    result,
  ]);
  const paths = names.split('\0').filter(Boolean);
  if (!paths.length) {
    return;
  }
  const proposal = await patch(run, base, result, paths);
  const proposed = changes(proposal);
  /** @type {Map<string,Set<string>>[]} */
  const again = [];
  for (const sha of own) {
    const change = await patch(run, `${sha}^`, sha, paths);
    again.push(changes(change));
  }
  const tips = await run(['merge-base', '--all', base, head]);
  for (const tip of tips.trim().split('\n')) {
    const landed = await patch(run, fork, tip, paths);
    const rest = await patch(run, tip, head, paths);
    const target = changes(landed);
    const work = changes(rest);
    for (const [path, lines] of proposed) {
      let foreign = lines.intersection(target.get(path) ?? new Set());
      for (const files of [work, ...again]) {
        foreign = foreign.difference(files.get(path) ?? new Set());
      }
      if (foreign.size) {
        throw conflict(undoesRevert);
      }
    }
  }
}
