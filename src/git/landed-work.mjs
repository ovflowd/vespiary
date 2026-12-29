import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { hasErrorCode } from '#core/errors.mjs';
import { openConflicts } from '#executor/conflict-hunks.mjs';
import { git, gitEnvironmentFrom, gitTry } from '#executor/git.mjs';
import { hostBranches } from '#executor/host-branches.mjs';

import { onTarget } from './branches/on-target.mjs';
import { SIGHTINGS } from './branches/plan.mjs';
import { branchName, targetStep } from './branches/work-target.mjs';
import { digest } from './queue/policy.mjs';
import { gitSiteGroups } from './site-groups.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { GitOptions } from '#executor/types.d.ts' */
/** @import { Sightings } from './branches/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { Site } from '#services/review/loop-upkeep.mjs' */

/** Comparing takes several Git processes per commit. The rest follows on the
 * next passes. */
const BATCH = 20;
/** Failed comparisons to repeat per pass. They have a limit of their own, so
 * that one which always fails keeps no new commit waiting. */
const RETRIES = 5;

/** Results by clone and target. They hold until the target moves.
 * Null means that the comparison failed.
 * @type {Map<string,{tip:string,heads:Map<string,boolean|'stale'|null>}>} */
const compared = new Map();

/** @param {string} repo - Clone
 * @param {string} base - Target branch
 * @param {string} tip - Its commit
 * @returns {Map<string,boolean|'stale'|null>} What is known about that commit */
const resultsOf = (repo, base, tip) => {
  const key = JSON.stringify([repo, base]);
  const known = compared.get(key);
  if (known?.tip === tip) {
    return known.heads;
  }
  const heads = new Map();
  compared.set(key, { tip, heads });
  return heads;
};

/** Jobs can write to the clone and its settings, and a merge can run commands
 * from there. A repository of its own only borrows the objects.
 * @param {ModuleContext} ctx - Daemon
 * @param {string} repo - Clone
 * @param {(options:GitOptions)=>Promise<void>} work - Comparison */
const borrow = async (ctx, repo, work) => {
  const cwd = await mkdtemp(join(ctx.paths.home, 'landed-'));
  const options = {
    cwd,
    env: {
      ...gitEnvironmentFrom(ctx.env ?? process.env),
      GIT_DIR: cwd,
      GIT_NO_LAZY_FETCH: '1',
    },
    timeoutMs: 30000,
  };
  try {
    await git(['init', '--bare', '--quiet', '--template='], options);
    // A file, not a variable: by it the jail knows whose objects these are.
    const objects = join(repo, '.git', 'objects');
    await writeFile(join(cwd, 'objects/info/alternates'), `${objects}\n`);
    await work(options);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
};

/** @param {ModuleContext} ctx - Daemon
 * @param {string} repo - Clone of one project
 * @param {(Site & {base:string})[]} sites - Commits
 * @param {{left:number,retries:number,stale:Set<string>}} budget - Comparisons left in this pass
 * @returns {Promise<string[]>} Loops whose change is on the target */
const inspectClone = async (ctx, repo, sites, budget) => {
  const host = await hostBranches(repo);
  /** @type {string[]} */
  const landed = [];
  /** @type {{id:string,head:string,tip:string,heads:Map<string,boolean|'stale'|null>}[]} */
  const open = [];
  for (const { id, base, head } of sites) {
    const tip = host?.branches.get(base);
    if (!tip) {
      continue;
    }
    const heads = resultsOf(repo, base, tip);
    const known = heads.get(head);
    if (known === 'stale') {
      budget.stale.add(id);
      continue;
    }
    if (known) {
      landed.push(id);
      continue;
    }
    const pool = known === null ? 'retries' : 'left';
    if (known !== false && budget[pool] > 0) {
      budget[pool]--;
      open.push({ id, head, tip, heads });
    }
  }
  if (open.length) {
    await borrow(ctx, repo, async options => {
      for (const { id, head, tip, heads } of open) {
        const result = await comparison(options, tip, head);
        heads.set(head, result);
        if (result === 'stale') {
          budget.stale.add(id);
        } else if (result) {
          landed.push(id);
        }
      }
    });
  }
  return landed;
};

/** A commit is always on the branch its own loop pushed it to, which says
 * nothing about where the work should go.
 * @param {ModuleContext} ctx - Daemon
 * @param {Site} site - Commit of a review loop
 * @param {string|null} fallback - Default branch of the project
 * @returns {Promise<string|undefined>} Branch the work is for, if any is known */
const targetOf = async ({ services }, site, fallback) => {
  const own = new Set(site.branches.map(branchName));
  const seen = new Set();
  let next = site.id;
  while (next && !seen.has(next)) {
    seen.add(next);
    try {
      const job = await services.jobs.get(next);
      if (job.projectId !== site.projectId) {
        break;
      }
      const { target, from = '', implicit } = targetStep(job, own);
      if (target) {
        return target;
      }
      if (implicit) {
        const base = fallback ?? 'HEAD';
        return own.has(base) ? undefined : base;
      }
      next = from;
    } catch (error) {
      if (!hasErrorCode(error, 'E_NOT_FOUND')) {
        throw error;
      }
      break;
    }
  }
  return undefined;
};

/** Branch cleanup can see the host even when only satellites have clones.
 * Match the repository, branch, target and exact commit, and keep reviews
 * that came after the sighting.
 * @param {ModuleContext} ctx - Daemon
 * @param {Site} site - Loop
 * @param {string} base - Target branch
 * @param {Sightings} seen - Host evidence
 * @returns {Promise<boolean>}
 * True only when the matching sighting is fresh enough for this review.
 */
const seenAfterReview = async (ctx, site, base, seen) => {
  const match = site.branches
    .map(name => seen[branchName(name)])
    .find(item => item?.target === base && item.sha === site.head);
  if (!match) {
    return false;
  }
  const root = await ctx.services.jobs.get(site.id);

  return match.at >= root.updatedAt;
};

/** Compare commits with their target branch in this node's clones, as last
 * fetched. Somebody can land work without the merge queue.
 * @param {ModuleContext} ctx - Daemon
 * @param {Site[]} sites - Commits of review loops
 * @param {Set<string>} [stale] - Receives confirmed merge conflicts
 * @returns {Promise<Set<string>>} Loops whose change is on the target */
export async function inspectLanded(ctx, sites, stale = new Set()) {
  /** @type {Set<string>} */
  const landed = new Set();
  const budget = { left: BATCH, retries: RETRIES, stale };
  /** Record verified sightings before spending the comparison budget.
   * @param {Site[]} group - Sites for one project
   * @param {Project['defaultBranch']} defaultBranch - Fallback target
   * @param {Sightings | null} seen - Branch cleanup evidence
   * @returns {Promise<(Site & { base: string; })[]>}
   * Targets that still require a landing comparison.
   */
  const remaining = async (group, defaultBranch, seen) => {
    /** @type {(Site & {base:string})[]} */
    const targets = [];
    for (const site of group) {
      const base = await targetOf(ctx, site, defaultBranch);
      if (!base) {
        continue;
      }
      if (seen) {
        const verified = await seenAfterReview(ctx, site, base, seen);
        if (verified) {
          landed.add(site.id);
          continue;
        }
      }
      targets.push({ ...site, base });
    }
    return targets;
  };
  for await (const { project, group, repo } of gitSiteGroups(ctx, sites)) {
    const clone = await stat(join(repo, '.git')).catch(() => null);
    const key = digest(JSON.stringify([project.id, project.source]));
    const seen = await ctx.services.kv.get(SIGHTINGS, key);
    const targets = await remaining(group, project.defaultBranch, seen);
    if (!clone || !targets.length) {
      continue;
    }
    const found = await inspectClone(ctx, repo, targets, budget);
    for (const loop of found) {
      landed.add(loop);
    }
  }
  return landed;
}

/** Only a conflict against the actual target says the work is stale.
 * The synthetic starts used for equivalence cannot establish that.
 * @param {GitOptions} options - Isolated comparison
 * @param {string} tip - Last observed target
 * @param {string} head - Work under review
 * @returns {Promise<boolean|'stale'|null>} Landed, open, conflicting or unknown */
async function comparison(options, tip, head) {
  const known = await gitTry(['cat-file', '-t', head], options);
  if (known?.trim() !== 'commit') {
    return false;
  }
  try {
    const reason = await onTarget(options, tip, head);
    if (reason !== undefined) {
      return reason === null ? null : true;
    }
    const conflicts = await openConflicts(
      (args, input) => git(args, { ...options, input }),
      tip,
      head
    );
    return conflicts.length ? 'stale' : false;
  } catch {
    return null;
  }
}
