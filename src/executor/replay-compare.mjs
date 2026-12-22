import { conflict } from '#core/errors.mjs';

import { patch } from './landing-diff.mjs';
import { inspectReverts, sameCommit } from './landing-rule.mjs';
import { changedPaths } from './shared-version.mjs';

/** @import {Run,ReplayReport} from './conflict-hunks.mjs' */
/** @import {Range} from './shared-version.mjs' */

/** @param {Run} run - Protected Git
 * @param {ReplayReport} report - Hunk evidence
 * @param {Range} range - Original and new range */
export async function compare(run, report, { base, head, fork }) {
  const { shared, altered, unseen, names } = await inspectReverts(run, {
    base,
    head,
    fork,
    result: 'HEAD',
    repaired: report.files,
  });
  const actual = await patch(run, base, 'HEAD');
  let approved = await patch(run, shared, head);
  if (unseen.size) {
    // The next reviewer has to see what the first one saw.
    const lands = await changedPaths(run, base, 'HEAD');
    approved = await patch(run, fork, head, [...names(lands)]);
    report.files = [...new Set([...report.files, ...unseen])];
  }
  const all = await compareCommits(run, report, base);
  // A lone commit that carries the whole approved change adds no evidence.
  const commits = all.filter(c => all.length > 1 || c.approved !== approved);
  if (/^\+(?:<<<<<<<|>>>>>>>)(?: |$)/m.test(actual)) {
    throw conflict('New conflict markers');
  }
  report.equivalent = !altered.length && !commits.length && !unseen.size;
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
    const same = await sameCommit(run, commit, replayed[index]);
    if (!same) {
      const approved = await patch(run, `${commit}^`, commit);
      const actual = await patch(run, `${replayed[index]}^`, replayed[index]);
      changed.push({ commit, approved, actual });
    }
  }
  return changed;
}
