/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { Check } from '../types.d.ts' */
/** @import { DaemonEnvironment } from './types.d.ts' */
/** @import { DaemonState } from './daemon.mjs' */

/**
 * @typedef {object} DoctorEnvironment
 * @property {NodeJS.ProcessEnv} env - What doctor runs local probes with
 * (git, tmux, bwrap, docker)
 * @property {BootstrapConfig | null} config - What the local checks read:
 * the home, the master key, the agent user and the cluster settings
 * @property {'daemon' | 'local'} source - Whose they are
 * @property {Check} check - Which was used, and why
 */

const CHECK = { id: 'environment', label: 'environment' };

const ROOT_DAEMON =
  " (everybody who may use the daemon, its orchestrator and its jobs has root's rights: give it an account of its own, docs/deployment/bare-metal.md#a-daemon-that-runs-as-root)";

/**
 * This shell's config with what the daemon resolved from its own environment
 * on top, such as the agent user its unit sets.
 *
 * @param {BootstrapConfig} config - The config as this shell loads it
 * @param {DaemonEnvironment} daemon - What the daemon runs with
 * @returns {BootstrapConfig} The config the daemon runs with, as far as the
 * checks read it
 */
const withDaemon = (config, daemon) => ({
  ...config,
  home: daemon.home,
  configFile: daemon.configFile,
  // A daemon without a key file reads its key from its environment.
  masterKey: daemon.masterKeyFile
    ? { file: daemon.masterKeyFile }
    : { env: 'VESPIARY_MASTER_KEY' },
  executor: { ...config.executor, ...daemon.executor },
  cluster: { ...config.cluster, ...daemon.cluster },
});

/**
 * The check that says doctor used the daemon's environment.
 *
 * @param {DaemonEnvironment} daemon - What the daemon runs with
 * @returns {Check} The check
 */
const daemonCheck = daemon => ({
  ...CHECK,
  status: daemon.user === 'root' ? 'warn' : 'ok',
  detail:
    `the daemon's, read over its unix socket: user ${daemon.user ?? 'unknown'}${daemon.user === 'root' ? ROOT_DAEMON : ''}, ` +
    `agent user ${daemon.executor.agentUser ?? 'none'}, PATH ${daemon.path ?? 'unset'}`,
  data: { source: 'daemon', ...daemon },
});

/**
 * Why doctor fell back to this shell's environment.
 *
 * @param {DaemonState} daemon - What the daemon answered
 * @returns {{ status: Check['status'], reason: string }} The verdict
 */
const fallback = daemon => {
  if (!daemon.up) {
    return { status: 'warn', reason: 'no daemon answered' };
  }

  if (!daemon.local) {
    // The agent checks still come from the daemon, which detects them.
    return {
      status: 'ok',
      reason:
        'the daemon runs elsewhere, so this checks this machine; the agent CLIs are as the daemon detects them',
    };
  }

  return {
    status: 'warn',
    reason: 'the daemon does not say what it runs with (older than this CLI?)',
  };
};

/**
 * The check that says doctor used this shell's environment, and why.
 *
 * @param {DaemonState} daemon - What the daemon answered
 * @param {NodeJS.ProcessEnv} env - This shell's environment
 * @param {BootstrapConfig | null} config - This shell's config
 * @returns {Check} The check
 */
const localCheck = (daemon, env, config) => {
  const { status, reason } = fallback(daemon);
  const agentUser = config?.executor.agentUser ?? 'none';

  return {
    ...CHECK,
    status,
    detail:
      `this shell's (${reason}): agent user ${agentUser} from config.yaml and VESPIARY_AGENT_USER, ` +
      `PATH ${env.PATH ?? 'unset'}; a service may run with others`,
    data: { source: 'local', path: env.PATH ?? null, agentUser },
  };
};

/**
 * What doctor checks this machine with: the environment of the daemon when it
 * runs here and says, since the CLI's shell may lack what the daemon's service
 * sets (its PATH, VESPIARY_AGENT_USER), else this shell's.
 *
 * @param {object} input - What doctor has
 * @param {NodeJS.ProcessEnv} input.env - This shell's environment
 * @param {BootstrapConfig | null} input.config - This shell's config
 * @param {DaemonState} input.daemon - What the daemon answered
 * @returns {DoctorEnvironment} The environment, the config and which they are
 */
export const resolveEnvironment = ({ env, config, daemon }) => {
  const { environment } = daemon;

  if (environment && daemon.local) {
    return {
      env: environment.path ? { ...env, PATH: environment.path } : env,
      config: config ? withDaemon(config, environment) : null,
      source: 'daemon',
      check: daemonCheck(environment),
    };
  }

  return {
    env,
    config,
    source: 'local',
    check: localCheck(daemon, env, config),
  };
};
