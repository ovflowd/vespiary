import { stat } from 'node:fs/promises';
import { join } from 'node:path';

import { runCommand } from '#core/process.mjs';
import { HARDENED_GIT } from '#executor/constants.mjs';
import { gitEnvironmentFrom } from '#executor/git.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Place,Site} from '#services/review/followup-upkeep.mjs' */

/** Read the clone the daemon already has. An answer that would need the
 * network, or that git could not give in full, is no answer.
 * @param {ModuleContext} ctx - Daemon
 * @param {string} repo - Shared clone */
function reader(ctx, repo) {
  const gitDir = join(repo, '.git');
  const env = {
    ...gitEnvironmentFrom(ctx.env ?? process.env),
    GIT_DIR: gitDir,
    GIT_COMMON_DIR: gitDir,
    GIT_NO_LAZY_FETCH: '1',
  };
  /** @param {string[]} args - Read-only git command
   * @returns {Promise<{code:number,out:string}|null>} Its answer */
  return async args => {
    const { code, stdout, stderr } = await runCommand(
      'git',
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
async function missing(read, { file, symbol, head }, tip) {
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
}

/** @param {ReturnType<typeof reader>} read - Clone
 * @param {Site} site - Reported place
 * @param {number} fetched - When the clone was last updated
 * @returns {Promise<Place>} What the target says */
async function inspect(read, site, fetched) {
  const tip = `refs/remotes/origin/${site.base}`;
  const known = await read(['rev-parse', '--verify', '--quiet', tip]);
  if (known?.code !== 0) {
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
}

/** Compare reported places with the target branch in this node's clones.
 * @param {ModuleContext} ctx - Daemon
 * @param {Site[]} sites - Places of open follow-ups
 * @returns {Promise<Map<string,Place>>} What is known, by record */
export async function inspectPlaces(ctx, sites) {
  const places = new Map();
  for (const [id, group] of Map.groupBy(sites, site => site.projectId)) {
    const project = await ctx.services.projects.find(id, { idOnly: true });
    if (project?.sourceKind !== 'git') {
      continue;
    }
    const repo = ctx.paths.repo(project.name);
    const updated = await stat(join(repo, '.git', 'FETCH_HEAD')).catch(
      () => null
    );
    if (!updated) {
      continue;
    }
    const read = reader(ctx, repo);
    for (const site of group) {
      // A clone fetched after the last check also has what had landed by then.
      const base = site.base ?? project.defaultBranch;
      if (
        base &&
        site.file &&
        site.symbol &&
        updated.mtimeMs > site.checkedAt
      ) {
        const place = await inspect(read, { ...site, base }, updated.mtimeMs);
        places.set(site.id, place);
      }
    }
  }
  return places;
}
