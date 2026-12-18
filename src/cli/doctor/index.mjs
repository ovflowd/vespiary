import { jobTotal } from '#executor/capacity.mjs';

import { agentChecks } from './agents.mjs';
import { daemonChecks } from './daemon.mjs';
import {
  configCheck,
  diskCheck,
  nodeCheck,
  permissionsCheck,
  toolChecks,
} from './environment.mjs';
import { gitChecks } from './git.mjs';
import { gpuCheck } from './gpu.mjs';
import { runtimeChecks } from './runtime.mjs';
import { sandboxCheck } from './sandbox.mjs';
import { webauthnCheck } from './webauthn.mjs';

/** @import { Check, Client } from '../types.d.ts' */

/**
 * @typedef {object} DoctorOptions
 * @property {NodeJS.ProcessEnv} env - The environment to check
 * @property {string} [home] - The data directory, when not the default
 * @property {string} [configFile] - The bootstrap config file, when not the
 * default
 * @property {() => Promise<Client>} client - Connects to the daemon
 */

/**
 * How many jobs this node runs at once before runner slots take theirs, as
 * the login rule counts it, from its executor.
 *
 * @param {any} executor - `GET /executor`, or null
 * @returns {number | null} The capacity, or null when unknown
 */
const nodeCapacity = executor => {
  if (executor?.jobCapacity) {
    return jobTotal(executor.jobCapacity);
  }

  return executor?.capacity ?? null;
};

/**
 * Runs every check of this installation, in a fixed order: the platform, the
 * config and its files, the daemon and its store, the agent CLIs, what the
 * daemon reports, and the passkey origins. Never throws: each failure becomes
 * a `fail` check.
 *
 * @param {DoctorOptions} options - Where to look and how to reach the daemon
 * @returns {Promise<Check[]>} The checks
 */
export const runDoctor = async ({ env, home, configFile, client }) => {
  const tools = await toolChecks(env);
  const { config, check } = await configCheck({ env, home, configFile });
  const checks = [nodeCheck(), ...tools, check];

  if (config) {
    const permissions = await permissionsCheck(config);
    const disk = await diskCheck(config.home);

    checks.push(permissions, disk);
  }

  const daemon = await daemonChecks(client, config);
  const capacity = nodeCapacity(daemon.runtime.executor);
  const agents = await agentChecks(daemon.settings, env, {
    home: config?.home ?? null,
    accounts: daemon.runtime.accounts,
    mode: config?.cluster.mode,
    capacity,
  });

  checks.push(...daemon.checks, ...agents);

  const sandbox = await sandboxCheck({
    config,
    settings: daemon.settings,
    env,
    capacity,
  });
  checks.push(sandbox);

  const gpu = await gpuCheck({ config, env });
  checks.push(gpu);

  if (daemon.status && daemon.settings) {
    checks.push(
      ...runtimeChecks(daemon.status, daemon.settings, daemon.runtime)
    );
  }

  const git = await gitChecks(client, {
    up: daemon.up,
    satellite: config?.cluster.mode === 'satellite',
  });
  checks.push(...git);

  if (daemon.settings && config) {
    checks.push(webauthnCheck(daemon.settings, config.listen));
  } else {
    checks.push({
      id: 'webauthn',
      label: 'passkey origins',
      status: 'skip',
      detail: daemon.up ? 'settings unavailable' : 'needs the daemon',
    });
  }

  return checks;
};
