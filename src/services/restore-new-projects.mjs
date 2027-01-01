/**
 * The projects that only a backup has: what a restore says of them, and what of
 * them it leaves off whatever the answer is.
 */
import { scrubText } from '#core/scrub.mjs';
import { shownAddress, shownText } from '#core/url.mjs';
import { asColumn, toJson } from '#store/columns.mjs';

import { settingsFor } from './ci.mjs';

/** @import { Queryable } from '#store/types.d.ts' */
/** @import { Project } from './types.d.ts' */

/**
 * @param {string} text - Of a project of the backup
 * @returns {string} It as a person is shown it
 */
const scrubbed = text => shownText(text, part => scrubText(part, Infinity));

/**
 * What a project would run, as the confirm question names it.
 *
 * @param {Project} project - A project only the backup has
 * @returns {string[]} E.g. `setupCommand="npm ci"`
 */
export const runs = project => {
  const overrides = project.providerOverrides;

  return [
    project.setupCommand &&
      `setupCommand=${JSON.stringify(project.setupCommand)}`,
    Object.keys(overrides).length > 0 &&
      `providerOverrides=${JSON.stringify(overrides)}`,
    project.reviewInstall && 'reviewInstall',
  ].filter(part => typeof part === 'string');
};

/**
 * @param {Project} project - A project only the backup has
 * @param {string} source - Its repository or folder, as the backup stores it
 * @param {string[]} parts - What is said of it
 * @returns {string | null} Its name, that address and the parts, or null
 * without any
 */
export const lineOf = ({ name, sourceKind, pushBranches }, source, parts) => {
  const all = [...parts, ...(pushBranches ? ['pushBranches'] : [])];
  // Not scrubbed: that can hide the host, which is what a person has to see.
  const at = ['git', 'path'].includes(sourceKind)
    ? ` (${shownAddress(source)})`
    : '';

  return all.length
    ? `${scrubbed(name)}${at}: ${scrubbed(all.join(', '))}`
    : null;
};

/**
 * What a yes to the list does not turn on. Pushing stays off until a person has
 * seen where it goes, and so does removing branches there. The CI watch is on
 * unless a project says otherwise, and asks GitHub by itself, with the host's
 * default account, about the repository that the backup named.
 *
 * @param {Queryable} db - The restored database
 * @param {Project[]} projects - Those only the backup has
 * @param {boolean} accepted - Whether their overrides stay
 * @returns {Promise<void>}
 */
export const keepUnreached = async (db, projects, accepted) => {
  for (const project of projects) {
    const providerOverrides = /** @type {Record<string, any>} */ (
      accepted ? { ...project.providerOverrides } : {}
    );
    const ci = settingsFor({ ...project, providerOverrides });

    if (ci) {
      providerOverrides.ci = { ...ci, observe: false };
    }

    if (project.sourceKind === 'git') {
      providerOverrides.gitPolicy = {
        ...providerOverrides.gitPolicy,
        deleteMerged: false,
      };
    }

    await db.run(
      'UPDATE projects SET push_branches = 0, provider_overrides = ? WHERE id = ?',
      [asColumn(toJson(providerOverrides)), project.id]
    );
  }
};
