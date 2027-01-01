import { z } from 'zod';

import { gitPolicySchema } from '#config/sections/git-policy.mjs';
import { landPolicy } from '#config/sections/merge-queue.mjs';
import { invalid } from '#core/errors.mjs';
import { jobBranch } from '#git/branches/work-target.mjs';

import { DEFAULT_BRANCH_PREFIX, FALLBACK_BRANCH_PREFIX } from './constants.mjs';

/** @import { Project, ServiceDeps, SettingsService } from './types.d.ts' */

/** @param {string} branch - Output branch
 * @returns {boolean} Whether the name belongs to the reserved round namespace
 */
export const isRoundBranch = branch =>
  jobBranch.test(branch) && /-r[1-9]\d*$/.test(branch);

/** @param {string} id - Job or series root
 * @param {string} branch - Proposed output
 * @param {string|null|undefined} recorded - Branch assigned to the job
 * @returns {boolean} Whether publication accepts this job ref
 */
export const publishableBranch = (id, branch, recorded) =>
  [DEFAULT_BRANCH_PREFIX + id, FALLBACK_BRANCH_PREFIX + id].includes(branch) ||
  (branch === recorded && isRoundBranch(branch));

/**
 * Whether a branch is named after one of the jobs, as their own or as a later
 * round of it.
 *
 * @param {string[]} ids - A job and the work it continues
 * @param {string} branch - Branch the job reports
 * @returns {boolean} False for the branch of other work
 */
export const inSeries = (ids, branch) => {
  const name = branch.replace(/^(vespiary\/j_[a-z0-9]{22})-r[1-9]\d*$/, '$1');
  return ids.some(id => publishableBranch(id, name, null));
};

/**
 * Read lineage established by the queue. Rerun and retry metadata can come
 * from enqueue input. Use the persisted series and resolved fix relations.
 * @param {Pick<ServiceDeps,'store'>} deps - Job store
 * @param {string} project - Publication project
 * @param {(string|undefined)[]} sources - Job or validated continuation sources
 * @returns {Promise<string[]>} Verified job and series ids
 */
export async function publicationLineage({ store }, project, sources) {
  const lineage = new Set();
  const pending = new Set(sources.filter(id => typeof id === 'string'));
  for (const id of pending) {
    const row = await store.get(
      'SELECT review_root,review_series_id FROM jobs WHERE id=? AND project_id=?',
      [id, project]
    );
    if (!row) {
      continue;
    }
    lineage.add(id);
    for (const root of [row.review_root, row.review_series_id]) {
      if (typeof root === 'string') {
        lineage.add(root);
        pending.add(root);
      }
    }
    const parents = await store.all(
      "SELECT related_id FROM job_relations WHERE job_id=? AND relation='fixOf'",
      [id]
    );
    for (const parent of parents) {
      lineage.add(String(parent.related_id));
      pending.add(String(parent.related_id));
    }
  }
  return [...lineage];
}

export const patterns = z.array(z.string().regex(/^[\w./-]+\*?$/)).max(256);

// A literal name or a nonempty prefix with one trailing star. Validate the
// prefix by substituting a valid suffix, including after a slash.
export const jobBranchPatterns = patterns.refine(values =>
  values.every(value => {
    const name = value.replace(/\*$/, 'x');
    return (
      name.length <= 200 &&
      !/^(?:[-/]|refs\/|origin\/|HEAD$)/i.test(name) &&
      !name.includes('..') &&
      !name.endsWith('.') &&
      name
        .split('/')
        .every(part => part && !part.startsWith('.') && !part.endsWith('.lock'))
    );
  })
);

/** @param {Project} project - Current project
 * @returns {string[]} Allowed custom names, none for a missing or invalid policy
 */
export const projectJobBranches = project =>
  jobBranchPatterns.safeParse(project.providerOverrides.jobBranchPatterns)
    .data ?? [];

/** @param {string} branch - Recorded work branch
 * @param {unknown} allowed - Owner's current list
 * @returns {boolean} Whether a custom name matches a project rule
 */
export const allowsJobBranch = (branch, allowed) => {
  const rules = jobBranchPatterns.safeParse(allowed);
  return (
    rules.success &&
    !/^vespiary(?:[/-]|$)/i.test(branch) &&
    branch !== 'HEAD' &&
    rules.data.some(rule =>
      rule.endsWith('*')
        ? branch.startsWith(rule.slice(0, -1))
        : branch === rule
    )
  );
};

/** What a node may call the branch of a job: the one the job records, or a name
 * that Vespiary makes for this job.
 * @param {{id:string,branch?:string|null}} job - Job and its recorded branch
 * @param {string} branch - What the node says
 * @returns {boolean} Whether the name is the job's */
export const namedForJob = ({ id, branch: recorded }, branch) =>
  branch === recorded ||
  branch === ownBranch(id) ||
  publishableBranch(id, branch, null);

/** Where a fix goes when the branch of its series cannot take it. The name does
 * not prove who pushed it, since **Queue fix** names branches after the job it
 * fixes. A remote with a branch named `vespiary` refuses it.
 * @param {string} id - Fix job
 * @returns {string} Branch */
export const ownBranch = id => `${DEFAULT_BRANCH_PREFIX}${id}-r1`;

/**
 * Snapshot the project's branch rules for enqueue and the fresh push grant.
 * @param {Project} project - Current project
 * @param {string[]} globalBases - Stored global queue bases
 * @returns {string[]} Protected names and trailing-star prefixes
 */
export const branchRules = (project, globalBases = []) => {
  const extra = patterns
    .default([])
    .safeParse(project.providerOverrides.protectedBranches);
  if (!extra.success) {
    throw invalid('invalid protectedBranches configuration');
  }
  return [
    ...extra.data,
    ...globalBases,
    ...gitPolicySchema.parse(project.providerOverrides.gitPolicy).landing
      .baseBranches,
    ...landPolicy.prefault({}).parse(project.providerOverrides.land)
      .baseBranches,
    ...landPolicy.prefault({}).parse(project.providerOverrides.mergeQueue)
      .baseBranches,
    ...(project.defaultBranch ? [project.defaultBranch] : []),
  ];
};

/**
 * A configured name like origin/foo can also be a literal branch on the remote.
 * @param {string[]} rules - Current policy and remote default
 * @returns {(ref: string) => boolean} Matcher for full refnames
 */
export const protectedRefMatcher = rules => {
  const names = new Set();
  const prefixes = new Set();
  for (const rule of ['main', 'master', 'release/*', ...rules]) {
    const literal = rule.toLowerCase();
    const normalized = literal.replace(
      /^(?:refs\/(?:heads\/|remotes\/origin\/)|origin\/)/,
      ''
    );
    for (const name of [literal, normalized]) {
      const ref = `refs/heads/${name}`;
      if (ref.endsWith('*')) {
        prefixes.add(ref.slice(0, -1));
      } else {
        names.add(ref);
      }
    }
  }
  return ref => {
    const name = ref.toLowerCase();
    return (
      names.has(name) ||
      prefixes.values().some(prefix => name.startsWith(prefix))
    );
  };
};

/**
 * @param {string} branch - Unqualified job branch
 * @param {string[] | undefined} rules - Current policy from the primary
 */
export const assertJobBranch = (branch, rules) => {
  if (
    !rules ||
    !/^(?![-/])(?!.*\.\.)[\w./-]+$/.test(branch) ||
    /^(?:refs|origin)\//i.test(branch) ||
    protectedRefMatcher(rules)(`refs/heads/${branch}`)
  ) {
    throw invalid('protected or invalid job branch');
  }
};

/**
 * Include every global landing base even when a project has overrides.
 * @param {Project} project - Current project
 * @param {SettingsService} settings - Instance policy
 * @returns {Promise<ReturnType<typeof branchRules>>} The branch rules of the
 * project with all landing bases.
 */
export const currentBranchRules = async (project, settings) => {
  const queue = await settings.get('mergeQueue');
  const defaults = await settings.get('gitPolicy');
  return branchRules(project, [
    ...queue.baseBranches,
    ...defaults.landing.baseBranches,
  ]);
};

/**
 * @param {Project} project - Project at enqueue
 * @param {string|null|undefined} branch - Requested name
 * @param {SettingsService} settings - Global settings
 */
export const checkRequestedBranch = async (project, branch, settings) => {
  if (branch) {
    const rules = await currentBranchRules(project, settings);
    assertJobBranch(branch, rules);
    if (
      !project.defaultBranch &&
      (project.sourceKind === 'git' || project.pushBranches)
    ) {
      throw invalid('configure the default branch before naming a job branch');
    }
  }
};
