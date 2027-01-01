import { pathExistsSync } from '#core/file-entry.mjs';
import { homeSelection, resolveHome } from '#core/paths.mjs';
import { jobTotal } from '#executor/capacity.mjs';

import { advisoriesCheck } from './advisories.mjs';
import { agentPortCheck } from './agent-port.mjs';
import { agentChecks, reportedAgentChecks } from './agents.mjs';
import { clonesCheck } from './clones.mjs';
import { cloudMetadataCheck } from './cloud-metadata.mjs';
import { resolveEnvironment } from './daemon-environment.mjs';
import { daemonChecks } from './daemon.mjs';
import { oldDatabasesCheck } from './database.mjs';
import { desktopChecks } from './desktop.mjs';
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
import { homeEntriesCheck } from './home-entries.mjs';
import { limitsCheck } from './limits.mjs';
import { reviewUserCheck } from './review-user.mjs';
import { runtimeChecks } from './runtime.mjs';
import { sandboxCheck } from './sandbox.mjs';
import { schedulerCheck } from './scheduler.mjs';
import { systemUpdatesCheck } from './system-updates.mjs';
import { webauthnCheck } from './webauthn.mjs';

/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { DaemonEnvironment } from './types.d.ts' */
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
 * sandbox, the GPU, names without a cloud's metadata service, and the CPU
 * scheduler.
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
  const metadata = await cloudMetadataCheck({ env });
  const port = await agentPortCheck(config);
  const scheduler = await schedulerCheck({ env });
  const review = await reviewUserCheck({ config, env });

  const checks = [
    ...agents,
    sandbox,
    gpu,
    metadata,
    port,
    ...(scheduler ? [scheduler] : []),
    ...(review ? [review] : []),
    homeEntriesCheck(daemon.environment),
  ];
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
 * @param {BootstrapConfig|null} config - Local config
 * @param {string|undefined} home - Requested home
 * @param {NodeJS.ProcessEnv} env - CLI environment
 * @param {DaemonEnvironment|null} daemon - Daemon environment
 * @returns {Promise<Check>} Deployed hooks
 */
const checkDeployed = (config, home, env, daemon) =>
  gateCheck(
    config?.home ?? home ?? resolveHome(env),
    daemon?.user,
    config?.executor.agentUser
  );

/**
 * Explains the local selection even when the daemon is offline.
 * @param {ReturnType<typeof homeSelection>} selection - CLI default
 * @param {string} [home] - Bootstrap home
 * @param {string} [flag] - Explicit CLI override
 * @returns {Check} Home and any competing desktop directory
 */
export const homeCheck = (selection, home = selection.home, flag) => {
  const reason =
    home === selection.home ? selection.reason : 'bootstrap config';
  const legacy = !flag && selection.legacy && home === selection.home;
  const other =
    legacy && pathExistsSync(selection.target)
      ? ` Also found ${selection.target}.`
      : '';
  const warning = legacy
    ? `. Legacy home in use.${other} To switch, stop the service, copy the whole home directory to an unused location, set VESPIARY_HOME (or reinstall the service with --home), then restart. Keep the old directory until you verify the new home with vespiary doctor.`
    : '';
  return {
    id: 'home',
    label: 'data home',
    status: legacy ? 'warn' : 'ok',
    detail: `${home} (${flag ? '--home' : reason})${warning}`,
  };
};

/**
 * The checks of the data directory: who may read it, how full its disk is,
 * whether its clones are sound, and what it keeps of old databases.
 *
 * @param {BootstrapConfig} config - The bootstrap config
 * @returns {Promise<Check[]>} The checks
 */
const dataChecks = async config => {
  const permissions = await permissionsCheck(config);
  const disk = await diskCheck(config.home);
  const clones = await clonesCheck(config);
  const copies = await oldDatabasesCheck(config);

  return [permissions, disk, clones, ...(copies ? [copies] : [])];
};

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
  const { config: local, check } = await configCheck({ env, home, configFile });
  const daemon = await daemonChecks(client, local);
  const environment = resolveEnvironment({
    env,
    config: local,
    daemon,
  });
  const { config } = environment;
  daemon.checks.push(homeCheck(homeSelection(env), local?.home ?? home, home));
  const desktop = await checkLoginService(environment, daemon, check);
  if (desktop) {
    return desktop;
  }
  const tools = await toolChecks(environment.env, config);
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
    check,
  ];

  if (config) {
    const files = await dataChecks(config);

    checks.push(...files);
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

/**
 * @param {DoctorEnvironment} environment - Local configuration
 * @param {DaemonState} daemon - Daemon results
 * @param {Check} check - Configuration result
 * @returns {Promise<Check[] | null>} Additional checks, or null when the configuration result stands on its own.
 */
const checkLoginService = async (environment, daemon, check) => {
  const { config } = environment;
  if (config && ['win32', 'darwin'].includes(process.platform)) {
    const desktop = await desktopChecks(
      config.files,
      daemon.environment?.folders
    );
    if (
      config.cluster.mode === 'satellite' &&
      !config.cluster.capabilities?.includes('agents')
    ) {
      const disk = await diskCheck(config.home);
      return [
        nodeCheck(),
        check,
        environment.check,
        disk,
        ...daemon.checks,
        ...desktop,
      ];
    }
    daemon.checks.push(...desktop);
  }
  return null;
};
