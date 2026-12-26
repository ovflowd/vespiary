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
 * @returns {{roles: Record<'orchestrator' | 'swarm' | 'research' | 'review',
 * string | null>, pickerRoles: Record<'orchestrator' | 'swarm' | 'research' |
 * 'review', string | null>, remoteRoles: Record<'orchestrator' | 'swarm' |
 * 'research' | 'review', string | null>, remotePickerRoles:
 * Record<'orchestrator' | 'swarm' | 'research' | 'review', string | null>}}
 * Role restrictions for local and remote selection, including picker rules.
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
   * @param {boolean} [choosing] - Allow a different model
   * @returns {{ orchestrator: string | null;
   * swarm: string | null;
   * research: string | null;
   * review: string | null;
   * }} The reason for disabling each role, or null when allowed.
   */
  const roles = (detection, choosing = false) => {
    /**
     * @param {ProvidersRoleQuery} query - Role and defaults
     * @returns {string | null}
     * A provider-specific restriction, or null when the role is allowed.
     */
    const check = query =>
      adapterRoleProblem(adapter, query, detection, choosing);
    /** @param {'swarm'|'review'} role - Job role
     * @param {'rw'|'ro'} jobMode - Job permissions
     * @returns {string | null}
     * The role restriction for the requested job mode, if any.
     */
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
