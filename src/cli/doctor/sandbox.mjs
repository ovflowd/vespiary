import { join } from 'node:path';

import { pathExists } from '#core/fs.mjs';
import { shellJoin } from '#core/shell.mjs';
import { requestAgent } from '#executor/isolation.mjs';
import { probeSandbox } from '#executor/sandbox-probe.mjs';
import { inContainer } from '#updates/system.mjs';

import { nodeRoles } from './agents.mjs';

/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { SandboxProbe } from '#executor/types.d.ts' */
/** @import { Check } from '../types.d.ts' */

const SANDBOX_DOCS = 'docs/deployment/bare-metal.md#codexs-sandbox-on-ubuntu';
const CONTAINER_DOCS = 'docs/deployment/docker.md#review-isolation';

/** The AppArmor profile for bwrap in this package, and where it goes. */
const PROFILE = join(import.meta.dirname, '../../../deploy/apparmor/bwrap');
const INSTALLED_PROFILE = '/etc/apparmor.d/bwrap';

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
 * @returns {Promise<{ who: string, probe: SandboxProbe | null, problem:
 * string | null }>} Who bwrap ran as, how it went, or why it could not run
 */
const runProbe = async (config, env) => {
  const agentUser = config?.executor.agentUser;
  if (!agentUser) {
    const probe = await probeSandbox(env);

    return { who: 'this user', probe, problem: null };
  }

  const who = `the agent user (${agentUser})`;
  try {
    const reply = await requestAgent(config.executor.agentSocket, {
      op: 'sandbox',
    });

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
 * The fix for a bwrap that the kernel refused the user namespace: the
 * AppArmor profile, or in a container the guide to prepare its host.
 *
 * @param {string} stderr - What bwrap printed
 * @param {boolean} container - Whether doctor runs in a container
 * @returns {string} The hint
 */
const failureHint = (stderr, container) => {
  if (
    !/uid map|user namespace|Permission denied|Operation not permitted/i.test(
      stderr
    )
  ) {
    return '';
  }

  return container
    ? `; prepare the container's host (${CONTAINER_DOCS})`
    : '; on Ubuntu 24.04 and later run as root: ' +
        `${shellJoin(['install', '-m', '0644', PROFILE, INSTALLED_PROFILE])} && ` +
        `apparmor_parser -r ${INSTALLED_PROFILE} (${SANDBOX_DOCS})`;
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
  const { who, probe, problem } = await runProbe(config, env);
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
    return {
      ...check,
      status: 'ok',
      detail: `bwrap creates a user namespace as ${who}`,
    };
  }

  const said = probe.stderr.split('\n')[0] || `exit code ${probe.code}`;
  const container = await inContainer({ env, exists });

  return {
    ...check,
    status: usesCodex ? 'fail' : 'warn',
    detail: `bwrap fails as ${who}, blocking parent reviews: ${said}${failureHint(probe.stderr, container)}`,
    data: { ...probe },
  };
};
