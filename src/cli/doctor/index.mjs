import { resolveHome } from '#core/paths.mjs';
import { jobTotal } from '#executor/capacity.mjs';
import { probeGrok } from '#providers/grok/probes.mjs';

import { advisoriesCheck } from './advisories.mjs';
import { agentChecks, reportedAgentChecks } from './agents.mjs';
import { resolveEnvironment } from './daemon-environment.mjs';
import { daemonChecks } from './daemon.mjs';
import {
  configCheck,
  diskCheck,
  gateCheck,
  nodeCheck,
  permissionsCheck,
  toolChecks,
} from './environment.mjs';
import { gitChecks } from './git.mjs';
import { gpuCheck } from './gpu.mjs';
import { limitsCheck } from './limits.mjs';
import { runtimeChecks } from './runtime.mjs';
import { sandboxCheck } from './sandbox.mjs';
import { systemUpdatesCheck } from './system-updates.mjs';
import { webauthnCheck } from './webauthn.mjs';

/** @import { Check, Client } from '../types.d.ts' */
/** @import { DaemonState } from './daemon.mjs' */
/** @import { DoctorEnvironment } from './daemon-environment.mjs' */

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
 * The agent CLI checks: the daemon's own detection when it gives one, which
 * runs as its user with its PATH and accounts, else detection here with the
 * environment doctor resolved.
 *
 * @param {DaemonState} daemon - What the daemon answered
 * @param {DoctorEnvironment} environment - What the local checks use
 * @param {number | null} capacity - This node's capacity, when known
 * @returns {Promise<Check[]>} The agent checks
 */
const agentsFor = async (daemon, environment, capacity) => {
  if (daemon.runtime.providers) {
    return reportedAgentChecks(
      daemon.runtime.providers,
      daemon.settings,
      daemon.runtime.providers.node?.platform ??
        daemon.environment?.platform ??
        process.platform
    );
  }

  const { config } = environment;

  return agentChecks(daemon.settings, environment.env, {
    home: config?.home ?? null,
    accounts: daemon.runtime.accounts,
    mode: config?.cluster.mode,
    capacity,
  });
};

/**
 * The checks of what jobs need on this machine: the agent CLIs, Codex's
 * sandbox and the GPU.
 *
 * @param {DaemonState} daemon - What the daemon answered
 * @param {DoctorEnvironment} environment - What the local checks use
 * @returns {Promise<Check[]>} The checks
 */
const jobChecks = async (daemon, environment) => {
  const { config, env } = environment;
  const capacity = nodeCapacity(daemon.runtime.executor);
  const agents = await agentsFor(daemon, environment, capacity);
  const sandbox = await sandboxCheck({
    config,
    settings: daemon.settings,
    env,
    capacity,
  });
  const gpu = await gpuCheck({ config, env });

  const checks = [...agents, sandbox, gpu];
  const grok = agents.find(check => check.id === 'agent:grok');
  if (
    grok?.status === 'ok' &&
    daemon.settings?.providers?.grok?.via !== 'opencode'
  ) {
    const result = await probeGrok(env);
    checks.push({
      id: 'grok-job',
      label: 'Grok can run a job',
      status: result === 'success' ? 'ok' : 'warn',
      detail:
        result === 'auth'
          ? 'Local probe needs XAI_API_KEY. Stored accounts were not tested.'
          : result,
    });
  }
  if (daemon.settings?.executor?.limits) {
    const check = await limitsCheck(
      daemon.settings.executor,
      Boolean(config?.executor.agentUser),
      env
    );
    checks.push(check);
  }
  return checks;
};

/**
 * @param {import('#config/types.d.ts').BootstrapConfig|null} config - Local config
 * @param {string|undefined} home - Requested home
 * @param {NodeJS.ProcessEnv} env - CLI environment
 * @param {import('./types.d.ts').DaemonEnvironment|null} daemon - Daemon environment
 * @returns {Promise<Check>} Deployed hooks
 */
const checkDeployed = (config, home, env, daemon) =>
  gateCheck(
    config?.home ?? home ?? resolveHome(env),
    daemon?.user,
    config?.executor.agentUser
  );

/**
 * Runs every check of this installation, in a fixed order: the platform, the
 * environment the checks use, the tools, the config and its files, the
 * daemon and its store, the agent CLIs, what the daemon reports, and the
 * passkey origins. The daemon is asked first, so the local checks use what it
 * runs with. Never throws: each failure becomes a `fail` check.
 *
 * @param {DoctorOptions} options - Where to look and how to reach the daemon
 * @returns {Promise<Check[]>} The checks
 */
export const runDoctor = async ({ env, home, configFile, client }) => {
  const loaded = await configCheck({ env, home, configFile });
  const daemon = await daemonChecks(client, loaded.config);
  const environment = resolveEnvironment({
    env,
    config: loaded.config,
    daemon,
  });
  const { config } = environment;
  const tools = await toolChecks(environment.env);
  const gate = await checkDeployed(config, home, env, daemon.environment);
  const updates = await systemUpdatesCheck({
    home: config?.home ?? null,
    agentUser: config?.executor.agentUser ?? null,
    env: environment.env,
  });
  const checks = [
    nodeCheck(),
    environment.check,
    ...tools,
    gate,
    updates,
    loaded.check,
  ];

  if (config) {
    const permissions = await permissionsCheck(config);
    const disk = await diskCheck(config.home);

    checks.push(permissions, disk);
  }

  const jobs = await jobChecks(daemon, environment);

  checks.push(...daemon.checks, ...jobs);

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

  const advisories = await advisoriesCheck(client, { up: daemon.up });

  checks.push(advisories);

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
