import { join } from 'node:path';

import { HARDENED_GIT, OFFLINE_GIT } from '#executor/constants.mjs';
import { gitEnvironmentFrom, runGit } from '#executor/git.mjs';
import { hostBranches } from '#executor/host-branches.mjs';

import { gitSiteGroups } from './site-groups.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Place, Site } from '#services/review/followup-upkeep.mjs' */

/** Read the clone the daemon already has. An answer that would need the
 * network, or that git could not give in full, is no answer.
 * @param {ModuleContext} ctx - Daemon
 * @param {string} repo - Shared clone
 * @returns {(args: string[]) => Promise<{ code: number; out: string; } | null>}
 * A repository-scoped command reader that rejects unavailable local evidence.
 */
export function reader(ctx, repo) {
  const gitDir = join(repo, '.git');
  const env = {
    ...gitEnvironmentFrom(ctx.env ?? process.env),
    GIT_DIR: gitDir,
    GIT_COMMON_DIR: gitDir,
    ...OFFLINE_GIT,
  };
  /** @param {string[]} args - Read-only git command
   * @returns {Promise<{code:number,out:string}|null>} Its answer */
  return async args => {
    const { code, stdout, stderr } = await runGit(
      [...HARDENED_GIT, '--literal-pathspecs', ...args],
      { cwd: repo, env, timeoutMs: 30000 }
    );

    return code === null || code > 1 || stderr.trim()
      ? null
      : { code, out: stdout.trim() };
  };
}

/** @param {ReturnType<typeof reader>} read - Clone
 * @param {Site} site - Reported place
 * @param {string} tip - Target branch as last fetched
 * @returns {Promise<string|undefined>} What is no longer there */
const missing = async (read, { file, symbol, head }, tip) => {
  // A branch also has names the target never had. Only what both once shared
  // can be gone.
  const shared = await read(['merge-base', head, tip]);
  if (!shared?.out) {
    return;
  }
  const { out: base } = shared;
  // Reviewers also name places in words. Only text the reported file had can
  // be found missing.
  const had = await read(['grep', '-qF', '-e', symbol, base, '--', file]);
  if (had?.code === 0) {
    const has = await read(['grep', '-qF', '-e', symbol, tip]);

    return has?.code === 1
      ? `\`${symbol}\` is no longer in the code`
      : undefined;
  }
  const before = await read(['ls-tree', '--name-only', base, '--', file]);
  const now = await read(['ls-tree', '--name-only', tip, '--', file]);

  return before?.out && now && !now.out
    ? `${file} is no longer in the code`
    : undefined;
};

/** @param {ReturnType<typeof reader>} read - Clone
 * @param {Site} site - Reported place
 * @param {string|undefined} tip - Target branch as last fetched
 * @param {number} fetched - When that was
 * @returns {Promise<Place>} What the target says */
const inspect = async (read, site, tip, fetched) => {
  if (!tip) {
    return {};
  }
  if (!site.onTarget) {
    const contained = await read([
      'merge-base',
      '--is-ancestor',
      site.head,
      tip,
    ]);
    if (contained?.code !== 0) {
      return { landed: false };
    }
  }
  const landed = !site.onTarget;
  if (fetched <= site.seenAt) {
    return { landed };
  }
  const gone = await missing(read, site, tip);

  return { landed, gone };
};

/** Compare reported places with the target branch in this node's clones.
 * @param {ModuleContext} ctx - Daemon
 * @param {Site[]} sites - Places of open follow-ups
 * @returns {Promise<Map<string,Place>>} What is known, by record */
export async function inspectPlaces(ctx, sites) {
  const places = new Map();
  for await (const { project, group, repo } of gitSiteGroups(ctx, sites)) {
    const fetched = await hostBranches(repo);
    if (!fetched) {
      continue;
    }
    const read = reader(ctx, repo);
    for (const site of group) {
      // A clone fetched after the last check also has what had landed by then.
      const base = site.base ?? project.defaultBranch;
      if (base && site.file && site.symbol && fetched.at > site.checkedAt) {
        const tip = fetched.branches.get(base);
        const place = await inspect(read, site, tip, fetched.at);
        places.set(site.id, place);
      }
    }
  }
  return places;
}
