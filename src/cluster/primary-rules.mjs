import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { SECTION_SCHEMAS } from '#config/settings.mjs';

import { KV_NAMESPACE, KV_RULES_KEY } from './constants.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { Project, SettingsService } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { GitRules, NodeRules, PrimaryRules } from './rules-types.d.ts' */

/**
 * What a primary tells its satellites, in the shape of its settings. A rule
 * that is missing is an error, not a default: a node must not take less than
 * the primary asks.
 */
export const rulesSchema = z.object({
  security: z.object({
    gate: z.object({
      enabled: z.boolean(),
      extraAsk: z.array(z.string()),
      extraDeny: z.array(z.string()),
    }),
  }),
  messaging: z.object({
    approvals: z.object({ timeoutSec: z.int().positive() }),
  }),
  swarm: z.object({ jobTimeoutMin: z.int().positive() }),
});

/**
 * Whether each satellite in this process has the rules of its primary's last
 * answer, or why it could not take them.
 *
 * @type {WeakMap<ModuleContext['config'], { current: boolean, problem: string | null }>}
 */
const states = new WeakMap();

/**
 * Whether this node has its primary's current rules.
 *
 * @param {Pick<ModuleContext, 'config'>} ctx - The satellite
 * @returns {{ current: boolean, problem: string | null }} False until its
 * first heartbeat brought them, and why it could not take the last ones
 */
export const rulesState = ({ config }) =>
  states.get(config) ?? { current: false, problem: null };

/**
 * Notes whether this node has its primary's current rules.
 *
 * @param {Pick<ModuleContext, 'config'>} ctx - The satellite
 * @param {boolean} current - Whether it has them
 * @param {string | null} [problem] - Why it could not take them
 * @returns {void}
 */
export const noteRules = ({ config }, current, problem = null) => {
  states.set(config, { current, problem });
};

/**
 * The rules this node has from its primary, which outlast a restart.
 *
 * @param {Pick<ModuleContext, 'config' | 'services'>} ctx - Config and
 * services
 * @returns {Promise<PrimaryRules | null>} Null on any node but a satellite,
 * and before the first ones
 */
export const primaryRules = async ({ config, services }) => {
  if (config.cluster.mode !== 'satellite') {
    return null;
  }

  const stored = await services.kv.get(KV_NAMESPACE, KV_RULES_KEY);

  return rulesSchema.safeParse(stored).data ?? null;
};

/**
 * Two lists as one, each entry once.
 *
 * @template T
 * @param {T[]} first - The entries that come first
 * @param {T[]} second - The entries to add
 * @returns {T[]} Every entry of both
 */
export const union = (first, second) => [
  ...first,
  ...second.filter(
    entry => !first.some(known => isDeepStrictEqual(known, entry))
  ),
];

/** Both times as a fresh install has them. */
const UNSET = {
  timeoutSec: SECTION_SCHEMAS.messaging.parse(undefined).approvals.timeoutSec,
  jobTimeoutMin: SECTION_SCHEMAS.swarm.parse(undefined).jobTimeoutMin,
};

/**
 * The shorter of a node's time and its primary's. The default is nobody's
 * choice, so a node nobody set up takes a longer one too.
 *
 * @param {keyof typeof UNSET} name - Which time
 * @param {number} own - The node's
 * @param {number} primary - The primary's
 * @returns {number} The time in force
 */
const shorter = (name, own, primary) =>
  own === UNSET[name] ? primary : Math.min(own, primary);

/**
 * Every settings section as jobs on this node run with it: the node's own, and
 * on a satellite its primary's rules with them, which only ever make it
 * stricter.
 *
 * @param {Pick<ModuleContext, 'config' | 'services'>} ctx - Config and
 * services
 * @returns {Promise<Settings>} The settings
 */
export const settingsInForce = async ctx => {
  const own = await ctx.services.settings.getAll();
  const rules = await primaryRules(ctx);

  if (!rules) {
    return own;
  }

  const { security, messaging, swarm } = own;
  const { gate } = rules.security;

  return {
    ...own,
    security: {
      ...security,
      gate: {
        enabled: security.gate.enabled || gate.enabled,
        extraAsk: union(security.gate.extraAsk, gate.extraAsk),
        extraDeny: union(security.gate.extraDeny, gate.extraDeny),
      },
    },
    messaging: {
      ...messaging,
      approvals: {
        ...messaging.approvals,
        timeoutSec: shorter(
          'timeoutSec',
          messaging.approvals.timeoutSec,
          rules.messaging.approvals.timeoutSec
        ),
      },
    },
    swarm: {
      ...swarm,
      jobTimeoutMin: shorter(
        'jobTimeoutMin',
        swarm.jobTimeoutMin,
        rules.swarm.jobTimeoutMin
      ),
    },
  };
};

/**
 * The rules a primary sends with each leased job and each heartbeat's answer.
 *
 * @param {Pick<SettingsService, 'get'>} settings - The primary's settings
 * @returns {Promise<PrimaryRules>} The rules
 */
export const rulesToSend = async settings => {
  const security = await settings.get('security');
  const messaging = await settings.get('messaging');
  const swarm = await settings.get('swarm');

  return rulesSchema.parse({ security, messaging, swarm });
};

/**
 * The checks and pre-push hooks a node's settings ask of every project.
 *
 * @param {Pick<SettingsService, 'get'>} settings - The node's settings
 * @returns {Promise<GitRules>} The rules
 */
export const gitRules = async settings => {
  const { checks } = await settings.get('mergeQueue');
  const { prePush, repoPrePush } = await settings.get('gitPolicy');

  return { checks, prePush, repoPrePush };
};

/**
 * @param {Project} project - The project
 * @returns {Record<string, any>} What it sets differently from the settings
 */
const overridesOf = project => project.providerOverrides;

/**
 * The Git rules a project's jobs take from the primary's settings because the
 * project says nothing of its own. A rule nobody set is left out, so the
 * node's own stays in force, on an older node too.
 *
 * @param {Project} project - The project
 * @param {GitRules} defaults - The primary's rules
 * @returns {Partial<GitRules>} The rules to send with the project
 */
const inheritedRules = (project, defaults) => {
  const { gitPolicy, land, mergeQueue } = overridesOf(project);
  const { checks, prePush, repoPrePush } = defaults;
  /** @type {Partial<GitRules>} */
  const rules = {};

  if (checks.length > 0 && !mergeQueue?.checks && !land?.checks) {
    rules.checks = checks;
  }

  if (prePush.length > 0 && !gitPolicy?.prePush) {
    rules.prePush = prePush;
  }

  if (repoPrePush && gitPolicy?.repoPrePush === undefined) {
    rules.repoPrePush = true;
  }

  return rules;
};

/**
 * A project with Git rules written into it, where every satellite reads them.
 *
 * @param {Project} project - The project
 * @param {Partial<GitRules>} rules - The rules
 * @returns {Project} The project its jobs run with
 */
const withGitRules = (project, { checks, ...hooks }) => {
  const overrides = overridesOf(project);

  return {
    ...project,
    providerOverrides: {
      ...overrides,
      ...(checks && { mergeQueue: { ...overrides.mergeQueue, checks } }),
      ...(Object.keys(hooks).length > 0 && {
        gitPolicy: { ...overrides.gitPolicy, ...hooks },
      }),
    },
  };
};

/**
 * What a lease says of its project. The rules it takes from the primary's
 * settings are in the project, where an older satellite reads them, and apart,
 * where a newer one adds its own.
 *
 * @param {Project} project - The project
 * @param {GitRules} defaults - The primary's rules
 * @returns {{ project: Project, gitRules: Partial<GitRules> }} Its part of
 * the answer
 */
export const ruledProject = (project, defaults) => {
  const rules = inheritedRules(project, defaults);

  return { project: withGitRules(project, rules), gitRules: rules };
};

/**
 * The satellite's own checks that a leased job runs with those of the
 * primary's settings. Its gate runs them with the shorter list for jobs too
 * (`mergeQueue.jobChecks`).
 *
 * @param {{ gitRules?: Partial<GitRules> }} answer - The lease's answer
 * @param {NodeRules | undefined} rules - The satellite's rules
 * @returns {string[][] | undefined} Its checks, if it adds any to the job's
 */
export const addedChecks = ({ gitRules: theirs }, rules) =>
  theirs?.checks && rules?.git.checks.length ? rules.git.checks : undefined;

/**
 * A leased project with the satellite's own Git rules next to those its jobs
 * take from the primary's settings.
 *
 * @param {{ project: Project, gitRules?: Partial<GitRules>,comparison?:Pick<Settings['mergeQueue'],'checkReaders'|'allowBaselineFailures'|'pauseOnRedBase'> }} answer - The
 * lease's answer; an older primary sends no `gitRules`
 * @param {NodeRules | undefined} rules - The satellite's rules
 * @returns {Project} The project its job runs with
 */
export const withOwnRules = (
  { project, gitRules: theirs, comparison },
  rules
) => {
  if (!theirs || !rules) {
    return project;
  }

  const { checks, prePush } = theirs;

  const joined = withGitRules(project, {
    ...theirs,
    ...(checks && { checks: union(checks, rules.git.checks) }),
    ...(prePush && { prePush: union(prePush, rules.git.prePush) }),
  });
  if (comparison) {
    const overrides = overridesOf(joined);
    overrides.mergeQueue = { ...overrides.mergeQueue, ...comparison };
  }
  return joined;
};
