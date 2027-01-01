import { join } from 'node:path';

import { stringify as stringifyYaml } from 'yaml';

import { prepareJoin } from '#cluster/join.mjs';
import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { readFileOrNull } from '#core/fs.mjs';
import { ensureNodeId } from '#core/node-id.mjs';
import { createPaths, ensureHomeDirs } from '#core/paths.mjs';
import { loadMasterKey } from '#core/secrets.mjs';
import { planAgentInstall, userNpmPrefix } from '#providers/install-plan.mjs';
import { runAgentInstall } from '#providers/installers.mjs';

import { createClient } from '../client.mjs';
import { DAEMON_START_WAIT_MS } from '../constants.mjs';
import { installService } from '../service.mjs';
import {
  initConfigFile,
  initHome,
  mergedConfig,
  readExistingConfig,
  writeCheckedConfig,
} from './config-file.mjs';
import {
  daemonAnswers,
  dashboardUrl,
  homePrefix,
  requestSetupCode,
  waitForDaemon,
} from './daemon.mjs';
import { seedThroughDaemon, seedThroughStore } from './store.mjs';

/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { Paths } from '#core/types.d.ts' */
/**
 * @import {
 *   InitInput,
 *   InitReport,
 *   InstallResult,
 *   ServiceResult,
 * } from '../types.d.ts'
 */
/** @import { SetupCode } from './types.d.ts' */
/** @import { DataOutcome } from './store.mjs' */

/**
 * Ignores progress reports.
 *
 * @returns {void}
 */
const ignoreStep = () => {};

/**
 * Checks the primary a satellite joins, which also normalizes its URL and
 * swaps a join code for the node's own token.
 *
 * @param {InitInput} input - The init input
 * @param {(text: string) => void} onStep - Reports progress
 * @returns {Promise<{ input: InitInput, warnings: string[] }>} The input with
 * the primary's URL and that token, and what the check warned about
 */
const checkJoin = async (input, onStep) => {
  if (!input.join) {
    return { input, warnings: [] };
  }

  onStep(`checking the primary at ${input.join.url}`);

  const plan = await prepareJoin({
    url: input.join.url,
    token: input.join.token,
    allowInsecure: input.join.insecure,
    nodeName: input.nodeName,
    labels: input.labels,
    capacity: input.capacity,
  });

  const { primaryUrl: url, nodeToken: token } = plan.cluster;

  return {
    input: { ...input, join: { ...input.join, url, token } },
    warnings: plan.warnings,
  };
};

/**
 * Merges and writes config.yaml when the merge changes it.
 *
 * @param
 * {{ input: InitInput, home: string, configFile: string, env: NodeJS.ProcessEnv }}
 * options - The init input, the data directory, the config file and the
 * daemon's environment
 * @returns {Promise<InitReport['config']>} Whether the file was created,
 * updated or left
 */
const writeConfig = async ({ input, home, configFile, env }) => {
  const existing = await readExistingConfig(configFile);
  const merged = await mergedConfig(existing, input, home);

  if (existing !== null && stringifyYaml(existing) === stringifyYaml(merged)) {
    return 'unchanged';
  }

  await writeCheckedConfig(configFile, merged, {
    env,
    home,
    created: existing === null,
  });

  return existing === null ? 'created' : 'updated';
};

/**
 * Installs the requested agent CLIs.
 *
 * @param {InitInput} input - The init input
 * @param {NodeJS.ProcessEnv} env - The environment
 * @param {(text: string) => void} onStep - Reports progress
 * @returns {Promise<InstallResult[]>} One outcome per agent
 */
const installAgents = async (input, env, onStep) => {
  const wanted = input.installAgents ?? [];

  if (wanted.length === 0) {
    return [];
  }

  onStep(`installing ${wanted.map(agent => agent.name).join(', ')}`);

  const prefix = await userNpmPrefix(env);
  const steps = planAgentInstall(wanted, {
    method: input.agentMethod ?? 'npm',
    prefix,
    env,
  });
  const agents = await runAgentInstall(steps, { env });

  return agents;
};

/**
 * Installs the systemd units the input asks for.
 *
 * @param
 * {{ input: InitInput, home: string, configFile: string, node: { config: BootstrapConfig } }}
 * setup - The init input, the data directory, the config file and the
 * config written (its `listen` is what vespiary.socket binds)
 * @param {NodeJS.ProcessEnv} env - The environment
 * @param {(text: string) => void} onStep - Reports progress
 * @returns {Promise<ServiceResult | null>} The unit, or null for none
 */
const installUnit = async ({ input, home, configFile, node }, env, onStep) => {
  if (!input.service || input.service === 'none') {
    return null;
  }

  onStep('installing the systemd units');

  const service = await installService({
    scope: input.service === 'systemd-system' ? 'system' : 'user',
    home,
    configFile: configFile === join(home, 'config.yaml') ? null : configFile,
    listen: node.config.listen,
    env,
  });

  return service;
};

/**
 * Waits for a freshly started daemon and asks it for a setup code.
 *
 * @param {string} socket - The daemon's socket
 * @param {(text: string) => void} onStep - Reports progress
 * @returns
 * {Promise<{ setupCode: SetupCode | null, completed: boolean } | null>} The
 * setup state, or null when the daemon did not answer in time
 */
const setupCodeFromNewDaemon = async (socket, onStep) => {
  onStep('waiting for the daemon to answer');

  const answers = await waitForDaemon(socket, DAEMON_START_WAIT_MS);

  if (!answers) {
    return null;
  }

  const code = await requestSetupCode(createClient({ kind: 'socket', socket }));

  return code.completed
    ? { setupCode: null, completed: true }
    : {
        setupCode: { code: code.code, expiresAt: code.expiresAt },
        completed: false,
      };
};

/**
 * The dashboard setup state at the end of init: what seeding found, or, when
 * init just started the daemon, a code from it.
 *
 * @param {DataOutcome} data - What seeding found
 * @param {{ waitFor: string | null, onStep: (text: string) => void }} options
 * - The socket of a daemon init started, and a progress callback
 * @returns {Promise<{ setupCode: SetupCode | null, setupCompleted: boolean }>}
 * The setup code and whether setup is complete
 */
const currentSetup = async (data, { waitFor, onStep }) => {
  const { setupCode, setupCompleted } = data;

  if (!waitFor || setupCompleted) {
    return { setupCode, setupCompleted };
  }

  const fresh = await setupCodeFromNewDaemon(waitFor, onStep);

  return {
    setupCode: fresh?.setupCode ?? setupCode,
    setupCompleted: fresh?.completed ?? setupCompleted,
  };
};

/**
 * The steps left for the admin after init, most urgent first.
 *
 * @param
 * {{ input: InitInput, home: string, env: NodeJS.ProcessEnv, satellite: boolean, running: boolean, setupCode: SetupCode | null, setupCompleted: boolean }}
 * state - What init did and found
 * @param {string[]} next - The steps found so far (agent logins, unit hints)
 * @returns {string[]} Every step
 */
const nextSteps = (state, next) => {
  const vespiary = `${homePrefix(state.home, state.env)}vespiary`;
  const steps = [...next];

  if (!state.running) {
    const flag =
      { darwin: ' --launchd', win32: ' --windows' }[
        /** @type {'darwin'|'win32'} */ (process.platform)
      ] ?? '';
    steps.unshift(
      `start the daemon: ${vespiary} daemon   (or: ${vespiary} install service${flag})`
    );
  }

  if (state.satellite) {
    return steps;
  }

  if (state.input.orchestrator) {
    const { provider } = state.input.orchestrator;

    steps.push(
      `the daemon starts the orchestrator (${provider}) right away: log its CLI in or add an account first (${vespiary} accounts add ${provider} ...)`
    );
  }

  if (!state.setupCompleted) {
    steps.push(
      state.setupCode
        ? 'open the dashboard and enter the setup code to register your first passkey (HTTPS or localhost only)'
        : `once the daemon runs, get a setup code with \`${vespiary} setup-code\` (the daemon also logs one) and register a passkey in the dashboard`
    );
  }

  return steps;
};

/**
 * Whether a satellite was given data that only the primary keeps (accounts
 * stay on the satellite, whose executor picks them).
 *
 * @param {InitInput} input - The init input
 * @returns {boolean} True when projects, people or channels were given
 */
const hasPrimaryData = input =>
  Boolean(
    input.projects.length || input.people.length || input.channels.length
  );

/**
 * Loads what the data phase needs from the written config.
 *
 * @param
 * {{ home: string, configFile: string, env: NodeJS.ProcessEnv, paths: Paths }}
 * options - The data directory, the config file, the daemon's environment and
 * the home's paths
 * @returns
 * {Promise<{ config: BootstrapConfig, masterKey: Awaited<ReturnType<typeof loadMasterKey>>, nodeId: string, running: boolean }>}
 * The config, the master key, the node id and whether a daemon already runs
 */
const loadNode = async ({ home, configFile, env, paths }) => {
  const config = await loadBootstrapConfig({ env, configFile, home });
  const masterKey = await loadMasterKey(config.masterKey, env);
  const nodeId = await ensureNodeId(paths.nodeId);
  const running = await daemonAnswers(config.socket);

  return { config, masterKey, nodeId, running };
};

/**
 * Writes the config and seeds the data: through the running daemon when there
 * is one, else directly into the store.
 *
 * @param {InitInput} initial - The init input
 * @param {{ env: NodeJS.ProcessEnv, onStep: (text: string) => void }} context
 * - The environment and a progress callback
 * @returns
 * {Promise<{ input: InitInput, home: string, configFile: string, configState: InitReport['config'], node: Awaited<ReturnType<typeof loadNode>>, data: DataOutcome, warnings: string[] }>}
 * What the setup phase did
 */
const setUpNode = async (initial, { env, onStep }) => {
  const home = initHome(initial, env);
  const configFile = initConfigFile(home, env);
  const paths = createPaths(home);

  await ensureHomeDirs(paths);

  const { input, warnings } = await checkJoin(initial, onStep);
  const childEnv = { ...env, VESPIARY_HOME: home };

  const tokenFile = join(home, 'node-token');
  const tokenBefore = await readFileOrNull(tokenFile);

  onStep(`writing ${configFile}`);

  const configState = await writeConfig({
    input,
    home,
    configFile,
    env: childEnv,
  });
  const node = await loadNode({ home, configFile, env: childEnv, paths });
  const satellite = node.config.cluster.mode === 'satellite';
  const context = {
    input,
    config: node.config,
    env: childEnv,
    satellite,
    onStep,
  };
  const data = await seedData(node, {
    ...context,
    masterKey: node.masterKey.key,
    keyCreated: node.masterKey.created,
    paths,
    nodeId: node.nodeId,
  });

  const tokenAfter = await readFileOrNull(tokenFile);

  if (node.running && tokenAfter !== tokenBefore) {
    warnings.push(
      'restart the daemon within 24 hours so it uses the new token'
    );
  }

  if (data.seed.kept.length > 0) {
    warnings.push(
      `already configured, kept as is: ${data.seed.kept.join(', ')} (re-run with --force to overwrite them with the given values)`
    );
  }

  return { input, home, configFile, configState, node, data, warnings };
};

/**
 * Seeds through the running daemon, or directly into the store.
 *
 * @param {{ running: boolean }} node - Whether a daemon already runs
 * @param {Parameters<typeof seedThroughStore>[0]} context - The data context
 * @returns {Promise<DataOutcome>} What seeding did
 */
const seedData = (node, context) =>
  node.running ? seedThroughDaemon(context) : seedThroughStore(context);

/**
 * Tells a node started without the `agents` capability that it needs no
 * agent CLI or account, and how to change its mind.
 *
 * @param {InitInput} input - The init input
 * @param {string} nodeId - This node's id
 * @param {boolean} satellite - Whether it joins a primary
 * @returns {string[]} The hint, or nothing for a node that runs agents
 */
const agentlessHint = (input, nodeId, satellite) => {
  if (!input.capabilities || input.capabilities.includes('agents')) {
    return [];
  }

  if (process.platform === 'win32') {
    return [
      'Windows supports Files only. Agent jobs and runners require Linux isolation.',
    ];
  }
  const where = satellite ? ' (on the primary)' : '';

  return [
    `this node runs no jobs, so it needs no agent CLI or account; to change that later: vespiary nodes capabilities ${nodeId} --enable agents${where}`,
  ];
};

/**
 * Bootstraps (or re-applies) an installation: config.yaml, master key, node
 * id, store migrations, settings and data from flags and the init file, a
 * dashboard setup code, optional agent CLIs and a systemd unit. Safe to
 * re-run: the config file is merged, seeds converge, and nothing is
 * duplicated.
 *
 * @param {InitInput} initial - The init input
 * @param {{ env: NodeJS.ProcessEnv, onStep?: (text: string) => void }} context
 * - The environment and a progress callback
 * @returns {Promise<InitReport>} What init did
 */
export const runInit = async (initial, { env, onStep = ignoreStep }) => {
  const setup = await setUpNode(initial, { env, onStep });
  const { input, home, configFile, node, data } = setup;
  const { config } = node;
  const satellite = config.cluster.mode === 'satellite';
  const next =
    satellite && hasPrimaryData(input)
      ? [
          'satellites take settings, projects, people and channels from the primary: run those commands there (accounts stay on the satellite)',
        ]
      : [];
  const agents = await installAgents(input, env, onStep);

  next.push(...agentlessHint(input, node.nodeId, satellite));
  next.push(
    ...agents
      .filter(agent => agent.ok)
      .map(agent => `log in ${agent.agent}: ${agent.login}`)
  );

  const service = await installUnit(setup, env, onStep);

  next.push(...(service?.hints ?? []));

  const running = node.running || Boolean(service?.systemctl?.ok);
  const { setupCode, setupCompleted } = await currentSetup(data, {
    waitFor: !node.running && running && !satellite ? config.socket : null,
    onStep,
  });
  const state = {
    input,
    home,
    env,
    satellite,
    running,
    setupCode,
    setupCompleted,
  };

  return {
    home,
    configFile,
    config: setup.configState,
    masterKey: {
      file: 'file' in config.masterKey ? config.masterKey.file : null,
      created: node.masterKey.created,
    },
    nodeId: node.nodeId,
    mode: config.cluster.mode,
    via: data.via,
    migrations: data.migrations,
    seeded: data.seed.seeded,
    settings: data.seed.settings,
    channels: input.channels.map(channel => channel.id),
    setupCode,
    setupCompleted,
    wizard: data.wizard,
    dashboardUrl: dashboardUrl(config.listen, input.publicUrl),
    agents,
    service,
    daemonRunning: node.running,
    warnings: setup.warnings,
    next: nextSteps(state, next),
  };
};
