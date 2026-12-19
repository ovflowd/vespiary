import { z } from 'zod';

import { gitPolicySchema } from '#config/sections/git-policy.mjs';
import { landPolicy } from '#config/sections/merge-queue.mjs';
import { conflict, invalid } from '#core/errors.mjs';

/** @import {Project} from './types.d.ts' */

const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);

export const pushCheckpoint = z.strictObject({
  identity: digest,
  branch: z.string().min(1).max(200),
  commit: oid,
  main: oid.nullable(),
  digest,
});

/**
 * Reject legacy alerts without a trusted pre-push baseline.
 * @param {unknown} saved - Stored verification evidence
 * @param {string|null} error - Last job or deferred push failure
 */
export const retryCheckpoint = (saved, error) => {
  if (saved === undefined && !error?.startsWith('SECURITY ALERT:')) {
    return;
  }
  const parsed = pushCheckpoint.safeParse(saved);
  if (!parsed.success) {
    throw conflict('retry requires the original remote snapshot');
  }
  return parsed.data;
};

export const patterns = z.array(z.string().regex(/^[\w./-]+\*?$/)).max(256);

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
 * @param {import('./types.d.ts').SettingsService} settings - Instance policy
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
 * @param {import("./types.d.ts").SettingsService} settings - Global settings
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
