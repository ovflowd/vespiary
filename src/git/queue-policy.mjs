import { createHash } from 'node:crypto';

import { landPolicy } from '#config/sections/merge-queue.mjs';
import { conflict } from '#core/errors.mjs';

import { parseRemote, repoWebUrl } from './remote.mjs';
/** @import {Project} from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @param {string} s - Source or policy */
export const digest = s => createHash('sha256').update(s).digest('hex');
/** Resolve sparse project overrides while preserving automatic enrollment for legacy land policies.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project */
export async function policyFor(ctx, p) {
  const defaults = await ctx.services.settings.get('mergeQueue');
  const legacy = p.providerOverrides.land;
  const policy = landPolicy.parse({
    ...defaults,
    ...(legacy ? { queueReviewedWork: true, ...legacy } : {}),
    .../** @type {object} */ (p.providerOverrides.mergeQueue),
  });
  const fallback = p.defaultBranch ? [p.defaultBranch] : [];
  const bases = policy.baseBranches.length
    ? [...new Set(policy.baseBranches)]
    : fallback;
  return { ...policy, bases };
}
/** @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {string} [target] - Requested branch */
export async function laneFor(ctx, p, target) {
  const policy = await policyFor(ctx, p);
  const base = target ?? policy.bases[0];
  if (
    p.sourceKind !== 'git' ||
    !p.pushBranches ||
    !policy.enabled ||
    !base ||
    !policy.bases.includes(base)
  ) {
    throw conflict(
      'Enable the Git merge queue and branch pushes and choose a configured base'
    );
  }
  const key = digest(
    JSON.stringify([
      p.id,
      p.source,
      base,
      policy.requireSignature,
      policy.checks,
      ...(policy.mergeMethod === 'squash' &&
      policy.allowBaselineFailures &&
      !policy.waitForRequiredCI &&
      !policy.pauseOnRedBase &&
      policy.approvalMode === 'per-entry'
        ? []
        : [
            policy.mergeMethod,
            policy.allowBaselineFailures,
            policy.waitForRequiredCI,
            policy.pauseOnRedBase,
            policy.approvalMode,
            policy.approvalHours,
          ]),
    ])
  );
  return { policy, key, base };
}
/** @param {string} source - Repository URL */
export function commitRoot(source) {
  const repo = parseRemote(source);
  if (!repo || !/^[-.a-z0-9]+$/.test(repo.host)) {
    return null;
  }
  const path =
    /** @type {Record<string,string>} */ ({
      'bitbucket.org': 'commits',
      'gitlab.com': '-/commit',
    })[repo.host] ?? 'commit';
  return `${repoWebUrl(repo)}/${path}/`;
}
