import { AGENTS } from '#providers/install-plan.mjs';
import { loginNeeded, resolveLogin } from '#providers/login.mjs';
import { runsProviderJobs } from '#services/nodes.mjs';

/** @import { LoginStatus } from '#providers/types.d.ts' */
/** @import { Check, DetectResult } from '../types.d.ts' */

/**
 * @typedef {object} AgentContext
 * @property {Record<string, any>} providers - The `providers` settings
 * section
 * @property {string[]} usedAs - The roles it fills on this node
 * @property {NodeJS.ProcessEnv} env - The environment detection runs in
 * @property {string | null} home - VESPIARY_HOME, where login accounts keep
 * their homes, or null when unknown
 * @property {any[]} accounts - The daemon's accounts
 * @property {boolean} needed - This node needs the provider signed in
 */

/**
 * @typedef {object} NodeRoleContext
 * @property {string} mode - `cluster.mode`
 * @property {number | null} capacity - How many jobs it runs at once, or null
 * when unknown (then it counts as running jobs)
 * @property {string} platform - `process.platform`
 */

/**
 * @typedef {object} LoginContext
 * @property {LoginStatus} [login] - Where the login comes from
 * @property {boolean} [needed] - This node needs the provider signed in;
 * true unless known otherwise
 */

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
 * Which roles each provider fills on one node, by the rule `loginNeeded`
 * applies to logins: the orchestrator only where the node can lead (a
 * satellite never does), the swarm and the reviewer only where it runs the
 * provider's jobs (not at capacity 0, and on a Mac only local models').
 *
 * @param {any} settings - Every settings section
 * @param {NodeRoleContext} node - What the node does
 * @returns {Map<string, string[]>} Provider id → roles, only those with any
 */
export const nodeRoles = (settings, node) => {
  const canLead = node.mode !== 'satellite';
  const runsJobs = node.capacity !== 0;
  /** @type {Map<string, string[]>} */
  const roles = new Map();

  for (const [provider, list] of providerRoles(settings)) {
    const filled = list.filter(role =>
      role === 'orchestrator'
        ? canLead
        : runsJobs && runsProviderJobs(node.platform, provider)
    );

    if (filled.length > 0) {
      roles.set(provider, filled);
    }
  }

  return roles;
};

/**
 * Whether this node needs a provider signed in: only where it fills a role
 * here. A satellite that runs jobs could still lease one that names another
 * provider, but its doctor holds it to the roles the settings give it, as the
 * primary's does, and says the rest are not needed on this node.
 *
 * @param {string[]} usedAs - The roles it fills on this node
 * @returns {boolean} True when a missing login here is a problem
 */
const neededForRoles = usedAs => usedAs.length > 0;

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
 * How an installed CLI's login reads, and whether a missing one is a warning.
 *
 * @param {boolean | undefined} authenticated - The login state, if known
 * @param {LoginContext} context - Where the login comes from, and whether
 * this node needs it
 * @returns {{ text: string, warn: boolean }} The detail suffix and the verdict
 */
const loginText = (authenticated, context) => {
  const text = authText(authenticated);

  if (authenticated === true && context.login?.account) {
    return {
      text: `${text} through account ${context.login.account.label}`,
      warn: false,
    };
  }

  if (authenticated !== false) {
    return { text, warn: false };
  }

  return context.needed === false
    ? { text: `${text}, not needed on this node`, warn: false }
    : { text, warn: true };
};

/**
 * Whether a local model runtime this node uses is down: it has no login, and
 * a server that does not answer is what fails its runs.
 *
 * @param {DetectResult} result - What detection found
 * @param {string[]} usedAs - Roles it fills on this node
 * @returns {boolean} True when the runtime is used and down
 */
const serverDown = (result, usedAs) =>
  usedAs.length > 0 && result.local?.running === false;

/**
 * The check of an agent CLI whose server, if it has one, is Vespiary's to use.
 *
 * @param {string} id - The provider id
 * @param {DetectResult} result - What detection found; `authenticated`
 * counts the enabled accounts
 * @param {string[]} [usedAs] - Roles this provider fills on this node; a
 * missing one then fails
 * @param {LoginContext} [context] - Where the login comes from, and whether
 * this node runs jobs
 * @returns {Check} The check
 */
const foundCheck = (id, result, usedAs = [], context = {}) => {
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
  const login = loginText(result.authenticated, context);

  return {
    ...check,
    status: login.warn || serverDown(result, usedAs) ? 'warn' : 'ok',
    detail: `${result.version ?? 'installed'}${login.text}${role}${detail}`,
    data: { ...result, ...(context.login ? { login: context.login } : {}) },
  };
};

/**
 * The check of one agent CLI from what its adapter detected.
 *
 * @param {string} id - The provider id
 * @param {DetectResult} result - What detection found; `authenticated`
 * counts the enabled accounts
 * @param {string[]} [usedAs] - Roles this provider fills on this node; a
 * missing one then fails
 * @param {LoginContext} [context] - Where the login comes from, and whether
 * this node runs jobs
 * @returns {Check} The check
 */
export const agentCheck = (id, result, usedAs = [], context = {}) =>
  result.local?.refused
    ? {
        id: `agent:${id}`,
        label: id,
        status: usedAs.length ? 'fail' : 'warn',
        detail: result.local.refused,
        data: { ...result },
      }
    : foundCheck(id, result, usedAs, context);

/**
 * The check of a provider the settings disable: a failure when this node
 * fills a role with it.
 *
 * @param {string} id - The provider id
 * @param {string[]} usedAs - The roles it fills on this node
 * @returns {Check} The check
 */
const disabledCheck = (id, usedAs) => ({
  id: `agent:${id}`,
  label: id,
  status: usedAs.length ? 'fail' : 'skip',
  detail: usedAs.length
    ? `disabled in settings, but the ${usedAs.join(' and ')} use it`
    : 'disabled in settings',
});

/**
 * Notes whose detection a check reports: the daemon's, or this shell's
 * when no daemon detected it.
 *
 * @param {Check} check - The check
 * @param {'daemon' | 'local'} source - Who detected
 * @returns {Check} The check, with `data.source`
 */
const detectedBy = (check, source) => ({
  ...check,
  data: { ...check.data, source },
});

/**
 * Detects one provider's CLI and whether it is logged in, with its default
 * home or any enabled account, turning a disabled provider or a failed
 * detection into its check.
 *
 * @param {any} adapter - The provider adapter
 * @param {AgentContext} context - Settings, roles, environment and accounts
 * @returns {Promise<Check>} The check
 */
const detectAgent = async (adapter, context) => {
  const { providers, usedAs, env } = context;
  const settings = providers[adapter.id] ?? {};
  const check = { id: `agent:${adapter.id}`, label: adapter.id };

  if (settings.enabled === false) {
    return disabledCheck(adapter.id, usedAs);
  }

  /**
   * Runs the adapter's detection with extra variables on top.
   *
   * @param {Record<string, string>} extra - Variables to add, such as an
   * account's home
   * @returns {Promise<DetectResult>} What was found
   */
  const detectWith = extra =>
    adapter.detect({
      settings,
      allProviders: providers,
      env: { ...env, ...settings.env, ...extra },
    });

  try {
    const result = await detectWith({});
    const login = await resolveLogin({
      adapter,
      detected: result,
      accounts: context.home ? context.accounts : [],
      home: context.home ?? '',
      detectWith,
    });

    return agentCheck(
      adapter.id,
      { ...result, authenticated: login.authenticated },
      usedAs,
      { login, needed: context.needed }
    );
  } catch (error) {
    return {
      ...check,
      status: usedAs.length ? 'fail' : 'warn',
      detail: `detect failed: ${/** @type {Error} */ (error).message}`,
    };
  }
};

/**
 * One check per provider from the daemon's own detection (`GET /providers`):
 * it runs the CLIs as the daemon's user, with its PATH and its accounts, and
 * says whether its node needs each login.
 *
 * @param {any} body - `GET /providers`
 * @param {any} settings - Every settings section, or null
 * @param {string} platform - The daemon's `process.platform`
 * @returns {Check[]} The agent checks
 */
export const reportedAgentChecks = (body, settings, platform) => {
  const node = {
    mode: body.node?.mode ?? 'standalone',
    capacity: body.node?.capacity ?? null,
    platform,
  };
  const roles = settings ? nodeRoles(settings, node) : new Map();

  return body.providers.map((/** @type {any} */ provider) => {
    /** @type {string[]} */
    const usedAs = roles.get(provider.id) ?? [];
    const { needed, ...login } = provider.login ?? {};
    const check = provider.enabled
      ? agentCheck(provider.id, provider.detected ?? {}, usedAs, {
          ...(provider.login ? { login } : {}),
          needed: settings ? neededForRoles(usedAs) : needed,
        })
      : disabledCheck(provider.id, usedAs);

    return detectedBy(check, 'daemon');
  });
};

/**
 * One check per provider adapter, in the registry's order, detected here.
 *
 * @param {any} settings - Every settings section, or null without a daemon
 * @param {NodeJS.ProcessEnv} env - The environment detection runs in
 * @param
 * {{ home?: string | null, accounts?: any[], mode?: string, capacity?: number | null, platform?: string }}
 * [node] - VESPIARY_HOME, the daemon's accounts, `cluster.mode`, this node's
 * capacity, when known, and its platform
 * @returns {Promise<Check[]>} The agent checks
 */
export const agentChecks = async (settings, env, node = {}) => {
  const { listProviders } = await import('#providers/registry.mjs');
  const providers = settings?.providers ?? {};
  const platform = node.platform ?? process.platform;
  const mode = node.mode ?? 'standalone';
  const capacity = node.capacity ?? null;
  const roles = settings
    ? nodeRoles(settings, { mode, capacity, platform })
    : new Map();
  /** @type {Check[]} */
  const checks = [];

  for (const adapter of listProviders()) {
    /** @type {string[]} */
    const usedAs = roles.get(adapter.id) ?? [];
    const check = await detectAgent(adapter, {
      providers,
      usedAs,
      env,
      home: node.home ?? null,
      accounts: node.accounts ?? [],
      needed: settings
        ? neededForRoles(usedAs)
        : loginNeeded({
            mode,
            capacity,
            provider: adapter.id,
            platform,
            orchestrates: false,
          }),
    });

    checks.push(detectedBy(check, 'local'));
  }

  return checks;
};
