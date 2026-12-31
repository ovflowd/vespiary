/** @import { VespiaryError } from '#core/errors.mjs' */

import { conflict } from '#core/errors.mjs';

import { differences, newReview, unlikeCommit } from './landing-rule.mjs';
import { verifiedListReferences } from './markdown-list-edits.mjs';
import { changedPaths } from './shared-version.mjs';

/** @import {Run,ReplayReport} from './conflict-hunks.mjs' */
/** @import {Range} from './shared-version.mjs' */

const BUDGET = 48000;

/**
 * @param {string} reason - Why no model can do it
 * @returns {VespiaryError}
 * An error carrying the recovery instruction shown to the owner.
 */
const unsuitable = reason =>
  conflict(`The result needs another review, but ${reason}. ${newReview}`);
const tooLarge = 'it is too large for the lightweight one';

/** What a reviewer sees of some files. A renamed file shows only its changes.
 * @param {Run} run - Protected Git
 * @param {string} from - Commit
 * @param {string} to - Commit
 * @param {Iterable<string>} files - By any name
 * @returns {Promise<string>}
 * The patch with zero context lines, or an empty string for no paths.
 */
const patch = async (run, from, to, files) => {
  const moved = await run([
    'diff-tree',
    '-r',
    '-z',
    '-M',
    '--diff-filter=R',
    '--name-status',
    from,
    to,
  ]);
  const rows = moved.split('\0');
  const paths = new Set(files);
  for (let i = 0; i + 2 < rows.length; i += 3) {
    const pair = rows.slice(i + 1, i + 3);
    if (pair.some(name => paths.has(name))) {
      pair.forEach(name => paths.add(name));
    }
  }
  if (!paths.size) {
    return '';
  }
  const names = [...paths].join('');
  if (names.includes('\uFFFD')) {
    throw unsuitable('the name of a file in it is not UTF-8');
  }
  // Each name is in the patch too, and a command line has a limit of its own.
  if (names.length > BUDGET) {
    throw unsuitable(tooLarge);
  }
  return run([
    '--literal-pathspecs',
    'diff',
    '--no-textconv',
    '--no-ext-diff',
    '--binary',
    '-U0',
    '-M',
    from,
    to,
    '--',
    ...paths,
  ]);
};

/** @param {Run} run - Protected Git
 * @param {ReplayReport} report - Hunk evidence
 * @param {Range & {reset:(to:string)=>Promise<void>}} range - Original and new
 * range, and what takes the checkout back
 * @param {boolean} listsOnly - Only ordinary Markdown conflicts without model answers or generation
 * @returns {Promise<ReplayReport>}
 * The replay report with the result of the equivalence check.
 */
export async function compare(run, report, range, listsOnly) {
  const { base, head, fork, reset } = range;
  if (report.generate) {
    // The generator still has to replace a part of this commit.
    return report;
  }
  const different = await differences(run, {
    base,
    head,
    fork,
    result: 'HEAD',
  });
  const { commits, files } = await compareCommits(run, report, base);
  report.equivalent = !different.size && !commits.length;
  report.files = [...new Set([...report.files, ...different, ...files])];
  const landed = await changedPaths(run, base, 'HEAD');
  if (!landed.size) {
    await reset(base);
    return report;
  }
  if (!report.files.length) {
    return report;
  }
  const approved = await patch(run, fork, head, report.files);
  const actual = await patch(run, base, 'HEAD', report.files);
  if (/^\+(?:<<<<<<<|>>>>>>>)(?: |$)/m.test(actual)) {
    throw conflict('New conflict markers');
  }
  if (listsOnly) {
    const listsVerified = await verifiedLists(run, report, { base, head });
    if (listsVerified) {
      report.files = [];
      return report;
    }
  }
  // A lone commit that carries the whole approved change adds no evidence.
  const shown = commits.filter(
    c => commits.length > 1 || c.approved !== approved
  );
  const evidence = {
    approved,
    actual,
    commits: shown.length ? shown : undefined,
  };
  report.comparison = JSON.stringify(evidence);
  if (report.comparison.length > BUDGET) {
    throw unsuitable(tooLarge);
  }
  // It explains the difference, but the verdict does not depend on it.
  const target = await patch(run, fork, base, report.files);
  const complete = JSON.stringify({ ...evidence, target });
  if (complete.length <= BUDGET) {
    report.comparison = complete;
  }
  // Every replayed commit lands, so the net diff could hide one from the owner.
  const view = shown.length
    ? ['log', '--reverse', '--patch', '--format=commit %h %s', `${base}..HEAD`]
    : ['diff', base, 'HEAD'];
  const diff = await run([...view, '--', ...report.files]);
  report.diff = diff.slice(0, BUDGET);
  return report;
}

/** Later commits can hide what an earlier one adds, yet all of them land.
 * @param {Run} run - Protected Git
 * @param {ReplayReport} report - Reviewed commits behind the replayed ones
 * @param {string} base - Target the replay started from
 * @returns {Promise<{commits:{commit:string,approved:string,actual:string}[],files:Set<string>}>} Commits that differ from their original, and in which files */
const compareCommits = async (run, { applied = [] }, base) => {
  /** @type {Set<string>} */
  let files = new Set();
  /** @type {{commit:string,approved:string,actual:string}[]} */
  const commits = [];
  if (!applied.length) {
    return { commits, files };
  }
  const range = await run(['rev-list', '--reverse', `${base}..HEAD`]);
  const replayed = range.trim().split('\n');
  if (replayed.length !== applied.length) {
    throw conflict('Replayed commits do not match the reviewed range');
  }
  for (const [index, commit] of applied.entries()) {
    const copy = replayed[index];
    const unlike = await unlikeCommit(run, commit, copy);
    if (unlike.size) {
      const approved = await patch(run, `${commit}^`, commit, unlike);
      const actual = await patch(run, `${copy}^`, copy, unlike);
      commits.push({ commit, approved, actual });
      files = files.union(unlike);
    }
  }
  return { commits, files };
};

/** Only the list rule can resolve Markdown without answers. Keep all
 * evidence for mixed repairs. Equivalence includes each rebased commit.
 * @param {Run} run - Protected Git
 * @param {ReplayReport} report - Compared replay
 * @param {{base:string,head:string}} range - Original target and reviewed head
 * @returns {Promise<boolean>} Whether all conflicts are independent list additions */
async function verifiedLists(run, report, { base, head }) {
  const independent =
    report.equivalent === true &&
    report.hunks.length > 0 &&
    report.hunks.every(
      h =>
        h.base === '' &&
        h.main.trim() &&
        h.incoming.trim() &&
        h.verifiedList === true
    ) &&
    report.files.every(path => report.hunks.some(h => h.path === path));
  if (!independent || (report.applied?.length ?? 0) <= 1) {
    return independent;
  }
  // A later clean commit can change a definition used by an earlier list item.
  for (const path of report.files) {
    const preserved = await verifiedListReferences(run, path, [
      base,
      head,
      'HEAD',
    ]);
    if (!preserved) {
      return false;
    }
  }
  return true;
}
