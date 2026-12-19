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
