import { pathExists } from '#core/file-entry.mjs';
import { requestAgent } from '#executor/isolation.mjs';
import { sandboxHint } from '#executor/sandbox-hint.mjs';
import {
  EMPTY_REVIEW_PROC,
  probeReviewSandbox,
  probeSandbox,
} from '#executor/sandbox-probe.mjs';
import { inContainer } from '#updates/system.mjs';

import { nodeRoles } from './agents.mjs';

/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { SandboxProbe } from '#executor/types.d.ts' */
/** @import { Check } from '../types.d.ts' */

/** Where the docs say how to let Codex's sandbox run on Ubuntu. */
export const SANDBOX_DOCS =
  'docs/deployment/bare-metal.md#codexs-sandbox-on-ubuntu';

/**
 * @typedef {object} SandboxCheckOptions
 * @property {BootstrapConfig | null} config - The bootstrap config, if it
 * loaded
 * @property {any} settings - Every settings section, or null without the
 * daemon
 * @property {NodeJS.ProcessEnv} env - The environment bwrap runs in, when it
 * runs here
 * @property {number | null} [capacity] - How many jobs this node runs at
 * once, when known
 * @property {NodeJS.Platform} [platform] - The platform, for tests
 * @property {(path: string) => Promise<boolean>} [exists] - For tests
 */

/**
 * Where bwrap ran and how, through the agent launcher when jobs run as the
 * agent user, since that user and its unit's sandbox are what Codex gets.
 * Only the job user is probed: a Codex orchestrator runs bwrap as the daemon
 * user, but Ubuntu's AppArmor userns rule is host-wide, so the result holds
 * for it too. Without a readable config this probes the user running doctor.
 *
 * @param {BootstrapConfig | null} config - The bootstrap config
 * @param {NodeJS.ProcessEnv} env - The environment for a local run
 * @param {'sandbox' | 'reviewSandbox'} op - The capability to check
 * @returns {Promise<{ who: string, probe: SandboxProbe | null, problem:
 * string | null }>} Who bwrap ran as, how it went, or why it could not run
 */
const runProbe = async (config, env, op) => {
  const agentUser = config?.executor.agentUser;
  if (!agentUser) {
    const probe = await (op === 'sandbox'
      ? probeSandbox(env)
      : probeReviewSandbox(env));

    return { who: 'this user', probe, problem: null };
  }

  const who = `the agent user (${agentUser})`;
  try {
    const reply = await requestAgent(config.executor.agentSocket, { op });

    return {
      who,
      probe: reply.sandbox ?? null,
      problem: reply.sandbox
        ? null
        : 'the agent launcher did not run bwrap (an older vespiary?)',
    };
  } catch (error) {
    return { who, probe: null, problem: /** @type {Error} */ (error).message };
  }
};

/**
 * Reports review isolation separately once the Codex user namespace works.
 * @param {Pick<SandboxCheckOptions, 'config' | 'env' | 'exists'>} options - Where to run
 * @param {string} who - The user that ran the probe
 * @returns {Promise<Pick<Check, 'status' | 'detail' | 'data'>>} The result
 */
const checkReview = async ({ config, env, exists = pathExists }, who) => {
  const { probe, problem } = await runProbe(config, env, 'reviewSandbox');
  const userNamespace = `bwrap creates a user namespace as ${who}`;
  if (!probe) {
    return {
      status: 'warn',
      detail: `${userNamespace}; could not check parent review isolation: ${problem}`,
    };
  }
  if (probe.code === 0) {
    if (probe.stderr === EMPTY_REVIEW_PROC) {
      return {
        status: 'warn',
        detail: `${userNamespace}; ${probe.stderr}. Run Codex reviews on a worker that permits a fresh /proc.`,
        data: { ...probe },
      };
    }
    return {
      status: 'ok',
      detail: `${userNamespace} and isolates parent reviews`,
    };
  }
  const { stderr, code } = probe;
  const said = stderr.split('\n')[0] || `exit code ${code}`;
  const container = await inContainer({ env, exists });
  const hint = sandboxHint(stderr, container);
  return {
    status: 'warn',
    detail: `${userNamespace}; parent review isolation failed: ${said}${hint ? `; ${hint}` : ''}`,
    data: { ...probe },
  };
};

/**
 * Checks bubblewrap, Codex's sandbox, can create a user namespace as the user
 * jobs run as. Every Codex command fails when it cannot, so a failure counts
 * only when Codex fills a role on this node.
 *
 * @param {SandboxCheckOptions} options - The config, settings, environment
 * and capacity
 * @returns {Promise<Check>} The check
 */
export const sandboxCheck = async ({
  config,
  settings,
  env,
  capacity = null,
  platform = process.platform,
  exists = pathExists,
}) => {
  const check = { id: 'sandbox', label: 'Codex sandbox and parent reviews' };
  if (platform !== 'linux') {
    return {
      ...check,
      status: 'skip',
      detail: 'parent reviews require Linux bubblewrap',
    };
  }

  const node = {
    mode: config?.cluster?.mode ?? 'standalone',
    capacity,
    platform,
  };
  const usesCodex = settings ? nodeRoles(settings, node).has('codex') : false;
  const { who, probe, problem } = await runProbe(config, env, 'sandbox');
  if (!probe) {
    return {
      ...check,
      status: 'warn',
      detail: `could not run bwrap as ${who}: ${problem}`,
    };
  }

  if (probe.errorCode === 'ENOENT') {
    return {
      ...check,
      status: 'warn',
      detail:
        `bwrap not found on ${who}'s PATH; ` +
        "install bubblewrap for parent reviews and Codex's sandbox",
    };
  }

  if (probe.code === 0) {
    const review = await checkReview({ config, env, exists }, who);
    return { ...check, ...review };
  }

  const said = probe.stderr.split('\n')[0] || `exit code ${probe.code}`;
  const container = await inContainer({ env, exists });
  const hint = sandboxHint(probe.stderr, container);

  return {
    ...check,
    status: usesCodex ? 'fail' : 'warn',
    detail: `bwrap fails as ${who}, blocking parent reviews: ${said}${hint ? `; ${hint}` : ''}`,
    data: { ...probe },
  };
};
