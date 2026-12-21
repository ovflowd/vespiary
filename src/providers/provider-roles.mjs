import { targetChoices } from '#services/queue/model.mjs';

import { adapterRoleProblem } from './roles.mjs';

/** @import {Settings} from '#config/types.d.ts' */
/** @import {DetectResult, ProviderAdapter, ProvidersRoleQuery} from './types.d.ts' */
/** @typedef {{overrides:Record<string,unknown>,nodeAffinity?:string}} JobTarget */

/**
 * @param {ProviderAdapter} adapter - Provider being listed
 * @param {Settings} all - Routing settings
 * @param {DetectResult} detected - Local detection
 * @param {JobTarget} [target] - Project and affinity for job pickers
 */
export const providerRoles = (adapter, all, detected, target) => {
  const { providers, orchestrator } = all;
  const { base, nodes } = targetChoices(
    all,
    target?.overrides ?? {},
    adapter.id,
    { nodeAffinity: target?.nodeAffinity }
  );
  // Unpinned jobs must also work on every configured node override.
  const choices = target ? [base, ...nodes] : [base];

  /** @param {DetectResult|null} detection - Known executor, if any
   * @param {boolean} [choosing] - Allow a different model */
  const roles = (detection, choosing = false) => {
    /** @param {ProvidersRoleQuery} query - Role and defaults */
    const check = query =>
      adapterRoleProblem(adapter, query, detection, choosing);
    /** @param {'swarm'|'review'} role - Job role
     * @param {'rw'|'ro'} jobMode - Job permissions */
    const job = (role, jobMode) => {
      for (const { model } of choices) {
        const problem = check({ role, model, jobMode, providers });
        if (problem) {
          return problem;
        }
      }
      return null;
    };
    return {
      orchestrator: check({
        role: 'orchestrator',
        model: orchestrator.provider === adapter.id ? orchestrator.model : null,
        mode: orchestrator.mode,
        providers,
      }),
      swarm: job('swarm', 'rw'),
      research: job('swarm', 'ro'),
      review: job('review', 'ro'),
    };
  };
  return {
    roles: roles(detected),
    pickerRoles: roles(detected, true),
    remoteRoles: roles(null),
    remotePickerRoles: roles(null, true),
  };
};
