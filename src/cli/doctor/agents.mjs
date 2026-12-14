import { AGENTS } from '../installers.mjs';

/** @import { Check, DetectResult } from '../types.d.ts' */

/**
 * Which roles each provider fills: the orchestrator (when enabled), the swarm
 * and the reviewer.
 *
 * @param {any} settings - Every settings section
 * @returns {Map<string, string[]>} Provider id → roles
 */
export const providerRoles = settings => {
  const assignments = [
    settings.orchestrator?.enabled === false
      ? null
      : [settings.orchestrator?.provider, 'orchestrator'],
    [settings.swarm?.provider, 'swarm'],
    settings.swarm?.review?.enabled === false
      ? null
      : [settings.swarm?.review?.provider, 'reviewer'],
  ];
  /** @type {Map<string, string[]>} */
  const roles = new Map();

  for (const [provider, role] of assignments.filter(item => item !== null)) {
    if (provider) {
      roles.set(provider, [...(roles.get(provider) ?? []), role]);
    }
  }

  return roles;
};

/**
 * How a detected login state reads.
 *
 * @param {boolean | undefined} authenticated - The login state, if known
 * @returns {string} A suffix for the check detail
 */
const authText = authenticated => {
  if (authenticated === undefined) {
    return '';
  }

  return authenticated ? ', authenticated' : ', not logged in';
};

/**
 * The check of one agent CLI from what its adapter detected.
 *
 * @param {string} id - The provider id
 * @param {DetectResult} result - What detection found
 * @param {string[]} [usedAs] - Roles the settings give this provider; a
 * missing one then fails
 * @returns {Check} The check
 */
export const agentCheck = (id, result, usedAs = []) => {
  const role = usedAs.length ? `, the ${usedAs.join(' and ')} provider` : '';
  const check = { id: `agent:${id}`, label: id };

  if (!result.installed) {
    const notExecutable = result.errorCode === 'EACCES';
    const hint =
      id in AGENTS && !notExecutable
        ? `vespiary install agents ${id}`
        : (result.detail ?? 'not configured');

    return {
      ...check,
      status: usedAs.length ? 'fail' : 'skip',
      detail: `${notExecutable ? 'not executable' : 'not installed'}${role} (${hint})`,
      data: { ...result },
    };
  }

  const detail = result.detail ? ` (${result.detail})` : '';

  return {
    ...check,
    status: result.authenticated === false ? 'warn' : 'ok',
    detail: `${result.version ?? 'installed'}${authText(result.authenticated)}${role}${detail}`,
    data: { ...result },
  };
};

/**
 * Detects one provider's CLI, turning a disabled provider or a failed
 * detection into its check.
 *
 * @param {any} adapter - The provider adapter
 * @param
 * {{ providers: Record<string, any>, usedAs: string[], env: NodeJS.ProcessEnv }}
 * context - The providers settings, the roles it fills and the environment
 * @returns {Promise<Check>} The check
 */
const detectAgent = async (adapter, { providers, usedAs, env }) => {
  const settings = providers[adapter.id] ?? {};
  const check = { id: `agent:${adapter.id}`, label: adapter.id };

  if (settings.enabled === false) {
    return {
      ...check,
      status: usedAs.length ? 'fail' : 'skip',
      detail: usedAs.length
        ? `disabled in settings, but the ${usedAs.join(' and ')} use it`
        : 'disabled in settings',
    };
  }

  try {
    const result = await adapter.detect({
      settings,
      allProviders: providers,
      env: { ...env, ...settings.env },
    });

    return agentCheck(adapter.id, result, usedAs);
  } catch (error) {
    return {
      ...check,
      status: usedAs.length ? 'fail' : 'warn',
      detail: `detect failed: ${/** @type {Error} */ (error).message}`,
    };
  }
};

/**
 * One check per provider adapter, in the registry's order.
 *
 * @param {any} settings - Every settings section, or null without a daemon
 * @param {NodeJS.ProcessEnv} env - The environment detection runs in
 * @returns {Promise<Check[]>} The agent checks
 */
export const agentChecks = async (settings, env) => {
  const { listProviders } = await import('#providers/registry.mjs');
  const providers = settings?.providers ?? {};
  const roles = settings ? providerRoles(settings) : new Map();
  /** @type {Check[]} */
  const checks = [];

  for (const adapter of listProviders()) {
    const check = await detectAgent(adapter, {
      providers,
      usedAs: roles.get(adapter.id) ?? [],
      env,
    });

    checks.push(check);
  }

  return checks;
};
