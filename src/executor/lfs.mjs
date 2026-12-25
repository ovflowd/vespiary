import { join } from 'node:path';

import { GIT_TIMEOUTS } from './constants.mjs';
import { userSettings } from './git-jail/user.mjs';
import { fetchLfs } from './origin-fetch.mjs';

/** @import { WorkspaceContext } from './types.d.ts' */

/**
 * Loads the Git LFS files of some commits into the shared clone. A checkout in
 * the jail has no network and takes them from there. Only where the daemon's
 * user has Git LFS set up; everywhere else checkouts hold the pointers. So they
 * do in a project whose `.lfsconfig` names another address.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The shared clone
 * @param {unknown[]} commits - The commits. Unknown ones are left out
 * @param {Record<string, string>} auth - The job's git credential, empty for
 * the node's own login
 * @returns {Promise<void>}
 */
export const loadLfs = async (context, repoDir, commits, auth) => {
  if (!context.isolated) {
    return;
  }
  const common = context.gitDirs.get(repoDir) ?? join(repoDir, '.git');
  const settings = await userSettings(context.env, 'files', {
    common,
    gitDir: common,
  });
  if (!settings.some(([key]) => key.startsWith('filter.lfs.'))) {
    return;
  }

  const using = [];
  for (const commit of new Set(commits.filter(Boolean).map(String))) {
    const found = await context.probe(
      [
        'grep',
        '--quiet',
        '--fixed-strings',
        '-e',
        'filter=lfs',
        commit,
        '--',
        ':(glob)**/.gitattributes',
      ],
      context.at(repoDir, GIT_TIMEOUTS.fetch)
    );
    if (found !== null) {
      using.push(commit);
    }
  }
  const own = [];
  for (const commit of using) {
    const address = await context.probe(
      ['config', '--blob', `${commit}:.lfsconfig`, '--get-regexp', 'url$'],
      context.at(repoDir)
    );
    if (address === null) {
      own.push(commit);
    }
  }
  if (own.length < using.length) {
    context.log.warn(
      { repoDir },
      'Git LFS files are not loaded: .lfsconfig names an address of its own, which gets no login'
    );
  }
  if (own.length > 0) {
    await fetchLfs(context, repoDir, auth, own);
  }
};
