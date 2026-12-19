import { z } from 'zod';

import { landPolicy } from '#config/sections/merge-queue.mjs';
import { invalid } from '#core/errors.mjs';

/** @import {Project} from './types.d.ts' */

const patterns = z.array(z.string().regex(/^[\w./-]+\*?$/)).max(256);

/**
 * Snapshot the project's branch rules for enqueue and the fresh push grant.
 * @param {Project} project - Current project
 * @param {string[]} globalBases - Stored global queue bases
 * @returns {string[]} Protected names and trailing-star prefixes
 */
export const branchRules = (project, globalBases = []) => {
  const extra = patterns.safeParse(
    project.providerOverrides.protectedBranches ?? []
  );
  if (!extra.success) {
    throw invalid('invalid protectedBranches configuration');
  }
  return [
    ...extra.data,
    ...globalBases,
    ...landPolicy.parse(project.providerOverrides.land ?? {}).baseBranches,
    ...landPolicy.parse(project.providerOverrides.mergeQueue ?? {})
      .baseBranches,
    ...(project.defaultBranch ? [project.defaultBranch] : []),
  ];
};

/**
 * @param {string} branch - Unqualified remote branch
 * @param {string[]} rules - Current policy and remote default
 */
export const isProtectedBranch = (branch, rules) =>
  ['main', 'master', 'release/*', ...rules].some(rule => {
    const name = rule
      .replace(/^(?:refs\/(?:heads\/|remotes\/origin\/)|origin\/)/i, '')
      .toLowerCase();
    return name.endsWith('*')
      ? branch.toLowerCase().startsWith(name.slice(0, -1))
      : branch.toLowerCase() === name;
  });

/**
 * @param {string} branch - Unqualified job branch
 * @param {string[] | undefined} rules - Current policy from the primary
 */
export const assertJobBranch = (branch, rules) => {
  if (
    !rules ||
    !/^(?![-/])(?!.*\.\.)[\w./-]+$/.test(branch) ||
    /^(?:refs|origin)\//i.test(branch) ||
    isProtectedBranch(branch, rules)
  ) {
    throw invalid('protected or invalid job branch');
  }
};

/**
 * @param {Project} project - Project at enqueue
 * @param {string|null|undefined} branch - Requested name
 * @param {import("./types.d.ts").SettingsService} settings - Global settings
 */
export const checkRequestedBranch = async (project, branch, settings) => {
  if (branch) {
    const policy = await settings.get('mergeQueue');
    assertJobBranch(branch, branchRules(project, policy.baseBranches));
    if (
      !project.defaultBranch &&
      (project.sourceKind === 'git' || project.pushBranches)
    ) {
      throw invalid('configure the default branch before naming a job branch');
    }
  }
};
