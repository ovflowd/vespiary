import { mkdir, readFile, stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';

import { invalid } from '#core/errors.mjs';
import { isNotFound, writeFileAtomic } from '#core/fs.mjs';
import { createPaths } from '#core/paths.mjs';
import { commandFailure, runCommand } from '#core/process.mjs';
import { POOL_SLICE } from '#executor/pool-cgroup.mjs';

import {
  MEMORY_SOCKET_UNIT,
  readInstalledCapacity,
} from './capacity-units.mjs';
import { createClient } from './client.mjs';
import {
  AGENT_SOCKET_UNIT,
  AGENT_USER,
  LINGER_DIR,
  SOCKET_UNIT,
  SYSTEM_UNIT_DIR,
  UNIT_NAME,
} from './constants.mjs';
import { stableNodePath } from './system.mjs';
import {
  renderAgentUnits,
  renderSocketUnit,
  renderUnit,
  socketListenStream,
  unitPath,
} from './systemd.mjs';

/**
 * @import {
 *   ServiceOptions,
 *   ServiceResult,
 *   ServiceScope,
 *   SystemctlResult,
 * } from './types.d.ts'
 */

/**
 * The text of a file.
 *
 * @param {string} path - The file
 * @returns {Promise<string | null>} Its text, or null when it does not exist
 */
const readIfExists = async path => {
  try {
    const text = await readFile(path, 'utf8');

    return text;
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }

    throw error;
  }
};

/**
 * The home directory of a local account (for the unit's PATH), via getent.
 *
 * @param {string} user - The account
 * @param {NodeJS.ProcessEnv} env - The environment getent runs in
 * @returns {Promise<string>} Its home directory
 */
const homeOf = async (user, env) => {
  if (user === userInfo().username) {
    return userInfo().homedir;
  }

  const result = await runCommand('getent', ['passwd', user], { env });
  const home = result.code === 0 ? result.stdout.split(':')[5] : undefined;

  if (!home) {
    throw invalid(`no local user ${user}`);
  }

  return home;
};

/**
 * Whether the agent user exists on this machine.
 *
 * @param {NodeJS.ProcessEnv} env - The environment getent runs in
 * @returns {Promise<boolean>} True when it exists
 */
const agentUserExists = async env => {
  const result = await runCommand('getent', ['passwd', AGENT_USER], { env });

  return result.code === 0;
};

/**
 * The agent user for a system unit, once it exists and its launcher socket is
 * installed (deploy/systemd/vespiary-agent.socket). A unit naming it before
 * then would lease no jobs.
 *
 * @param {NodeJS.ProcessEnv} env - The environment the checks run in
 * @returns {Promise<string | null>} The agent user, or null
 */
const installedAgentUser = async env => {
  const exists = await agentUserExists(env);

  if (!exists) {
    return null;
  }

  const socket = await runCommand(
    'systemctl',
    ['show', '--property=LoadState', '--value', AGENT_SOCKET_UNIT],
    { env }
  );
  const loaded = socket.code === 0 && socket.stdout.trim() === 'loaded';

  return loaded ? AGENT_USER : null;
};

/**
 * Writes a unit file when its text changed.
 *
 * @param {string} path - The unit file
 * @param {string} text - Its new text
 * @returns {Promise<'created' | 'updated' | 'unchanged'>} What happened
 */
const writeUnit = async (path, text) => {
  const previous = await readIfExists(path);

  if (previous === text) {
    return 'unchanged';
  }

  await mkdir(dirname(path), { recursive: true, mode: 0o755 });
  await writeFileAtomic(path, text, { mode: 0o644 });

  return previous === null ? 'created' : 'updated';
};

/**
 * Runs `systemctl` steps in order, stopping at the first failure.
 *
 * @param {string[][]} steps - The arguments of each call
 * @param {NodeJS.ProcessEnv} env - The environment systemctl runs in
 * @returns {Promise<SystemctlResult>} The steps run, and the failure if any
 */
const runSystemctl = async (steps, env) => {
  /** @type {string[]} */
  const done = [];

  for (const args of steps) {
    const result = await runCommand('systemctl', args, { env });

    done.push(`systemctl ${args.join(' ')}`);

    if (result.code !== 0) {
      return { ok: false, steps: done, detail: commandFailure(result) };
    }
  }

  return { ok: true, steps: done };
};

/**
 * A system install as root also writes and enables the agent launcher, so jobs
 * run as the agent user once it exists. Creating that user is left to the
 * admin: the hint has the command.
 *
 * @param
 * {{ home: string, user: string, userHome: string, env: NodeJS.ProcessEnv, nodePath: string, settingsSeed?: ServiceOptions['settingsSeed'], print?: boolean }}
 * options - The daemon's home, its account and that account's home, the
 * Node.js binary the units start; `print` skips the install
 * @returns {Promise<string[]>} Hints for the admin
 */
const installAgentLauncher = async ({
  home,
  user,
  userHome,
  env,
  nodePath,
  settingsSeed,
  print,
}) => {
  if (print) {
    return [];
  }

  const client = createClient({
    kind: 'socket',
    socket: createPaths(home).socket,
  });
  const { current, limits, poolMax, poolJobMax } = await readInstalledCapacity(
    client,
    settingsSeed
  );
  const hints = current
    ? []
    : [
        'daemon unavailable, installed agent limits from seed settings or defaults',
      ];
  const group = user;
  const units = renderAgentUnits({
    limits,
    poolMax,
    poolJobMax,
    home,
    user,
    group,
    userHome,
    nodePath,
  });

  for (const [name, text] of Object.entries(units)) {
    await writeUnit(join(SYSTEM_UNIT_DIR, name), text);
  }

  const enabled = await runSystemctl(
    [
      ['daemon-reload'],
      ['enable', '--now', POOL_SLICE, AGENT_SOCKET_UNIT, MEMORY_SOCKET_UNIT],
    ],
    env
  );

  if (!enabled.ok) {
    return [`could not enable ${AGENT_SOCKET_UNIT} (${enabled.detail})`];
  }

  const exists = await agentUserExists(env);

  return exists
    ? hints
    : [
        ...hints,
        `jobs run as the agent user once it exists: useradd --system --no-create-home --home-dir /nonexistent --gid ${group} --shell /usr/sbin/nologin ${AGENT_USER}, then run this again`,
      ];
};

/**
 * The steps that start the daemon behind vespiary.socket. A new or changed
 * socket can only bind once the daemon lets go of the address, so the daemon
 * stops first; otherwise the socket stays up and only the daemon restarts.
 *
 * @param {string[]} scopeArgs - `--user` or nothing
 * @param {{ socketChanged: boolean, restart: boolean }} changes - Which
 * units changed
 * @returns {string[][]} The systemctl calls
 */
const socketStartSteps = (scopeArgs, { socketChanged, restart }) => {
  if (socketChanged) {
    return [
      [...scopeArgs, 'stop', UNIT_NAME],
      [...scopeArgs, 'restart', SOCKET_UNIT],
      [...scopeArgs, 'start', UNIT_NAME],
    ];
  }

  return [
    [...scopeArgs, 'start', SOCKET_UNIT],
    [...scopeArgs, restart ? 'restart' : 'start', UNIT_NAME],
  ];
};

/**
 * Enables (and starts or restarts) the daemon unit and its socket.
 *
 * @param
 * {{ scope: ServiceScope, start: boolean, restart: boolean, socketFile: 'created' | 'updated' | 'unchanged' | null, env: NodeJS.ProcessEnv }}
 * options - The scope, whether to start it, whether the service changed,
 * what happened to the socket unit (null: there is none) and the environment
 * @returns {Promise<SystemctlResult>} What systemctl did
 */
const enableUnit = ({ scope, start, restart, socketFile, env }) => {
  const scopeArgs = scope === 'user' ? ['--user'] : [];
  const units = socketFile ? [SOCKET_UNIT, UNIT_NAME] : [UNIT_NAME];
  const steps = [
    [...scopeArgs, 'daemon-reload'],
    [...scopeArgs, 'enable', ...units],
  ];

  if (start && !socketFile) {
    steps.push([...scopeArgs, restart ? 'restart' : 'start', UNIT_NAME]);
  } else if (start) {
    steps.push(
      ...socketStartSteps(scopeArgs, {
        socketChanged: socketFile !== 'unchanged',
        restart,
      })
    );
  }

  return runSystemctl(steps, env);
};

/**
 * The hint about lingering: a user service stops at logout without it.
 *
 * @returns {Promise<string[]>} The hint, or none when lingering is on
 */
const lingerHints = async () => {
  const name = userInfo().username;

  try {
    await stat(join(LINGER_DIR, name));

    return [];
  } catch {
    return [
      `user services stop when you log out; to keep Vespiary running, have an admin run: loginctl enable-linger ${name}`,
    ];
  }
};

/**
 * The account a system unit runs as, with its home; user units run as the
 * user that manages them.
 *
 * @param {ServiceOptions} options - The install options
 * @returns {Promise<{ user: string, userHome: string } | null>} The account
 * and its home, or null for a user unit
 */
const systemAccount = async ({ scope, user, env }) => {
  if (scope !== 'system') {
    return null;
  }

  const account = user ?? userInfo().username;
  const userHome = await homeOf(account, env);

  return { user: account, userHome };
};

/**
 * Renders a system unit and collects the hints it needs. Unless printing, it
 * first installs the agent launcher.
 *
 * @param {ServiceOptions} options - The install options
 * @param {{ user: string, userHome: string }} account - The daemon's account
 * @param {boolean} socket - Whether vespiary.socket holds the address
 * @returns {Promise<{ unit: string, hints: string[] }>} The unit and the hints
 */
const prepareSystemUnit = async (options, { user, userHome }, socket) => {
  const { env, home } = options;
  const nodePath = await stableNodePath(env);
  const hints = await installAgentLauncher({
    home,
    user,
    userHome,
    env,
    nodePath,
    settingsSeed: options.settingsSeed,
    print: options.print,
  });
  const agentUser = await installedAgentUser(env);
  const unit = renderUnit({
    scope: 'system',
    home,
    configFile: options.configFile,
    user,
    userHome,
    agentUser,
    socket,
    nodePath,
  });

  if (!agentUser) {
    hints.push(
      `jobs will run as ${user}, which can read master.key and the database; to run them as ${AGENT_USER}, set up the user and ${AGENT_SOCKET_UNIT} (docs/security.md#agent-user) and run this again`
    );
  }

  return { unit, hints };
};

/**
 * Renders the unit, and for a system unit collects the hints it needs.
 *
 * @param {ServiceOptions} options - The install options
 * @param {{ user: string, userHome: string } | null} account - The daemon's
 * account, null for a user unit
 * @param {boolean} socket - Whether vespiary.socket holds the address
 * @returns {Promise<{ unit: string, hints: string[] }>} The unit and the hints
 */
const prepareUnit = async (options, account, socket) => {
  if (account) {
    return prepareSystemUnit(options, account, socket);
  }

  const nodePath = await stableNodePath(options.env);
  const unit = renderUnit({
    scope: options.scope,
    home: options.home,
    configFile: options.configFile,
    socket,
    nodePath,
  });

  return { unit, hints: [] };
};

/**
 * The command that installs a system unit without this process being root.
 *
 * @param {{ path: string, socketPath: string | null }} paths - Where the
 * units go; no socket path when there is no socket unit
 * @returns {string} The shell command
 */
const sudoInstallCommand = ({ path, socketPath }) => {
  const print = 'vespiary install service --systemd-system --print';

  if (!socketPath) {
    return `${print} | sudo tee ${path} >/dev/null && sudo systemctl daemon-reload && sudo systemctl enable --now ${UNIT_NAME}`;
  }

  return `${print} | sudo tee ${path} >/dev/null && ${print} socket | sudo tee ${socketPath} >/dev/null && sudo systemctl daemon-reload && sudo systemctl stop ${UNIT_NAME} && sudo systemctl enable --now ${SOCKET_UNIT} ${UNIT_NAME}`;
};

/**
 * A hint about a socket unit left from a `listen` setting systemd could bind:
 * it would keep holding the old address.
 *
 * @param {ServiceScope} scope - User or system unit
 * @param {string} socketPath - Where the socket unit is
 * @returns {Promise<string[]>} The hint, or none when there is no such unit
 */
const staleSocketHints = async (scope, socketPath) => {
  const stale = await readIfExists(socketPath);

  if (stale === null) {
    return [];
  }

  const systemctl = scope === 'user' ? 'systemctl --user' : 'systemctl';

  return [
    `listen.host is not an IP address, so systemd cannot hold it; ${socketPath} still holds the old one: ${systemctl} disable --now ${SOCKET_UNIT} && rm ${socketPath}`,
  ];
};

/**
 * What `--print` returns: the units, nothing written.
 *
 * @param
 * {{ scope: ServiceScope, path: string, unit: string, socketPath: string, socketUnit: string | null, hints: string[] }}
 * rendered - The scope, the units and where they would go, and the hints
 * @returns {ServiceResult} The printed units
 */
const printedResult = ({
  scope,
  path,
  unit,
  socketPath,
  socketUnit,
  hints,
}) => {
  const socket = socketUnit
    ? {
        path: socketPath,
        unit: socketUnit,
        file: /** @type {const} */ ('printed'),
      }
    : null;

  return {
    scope,
    path,
    unit,
    file: 'printed',
    socket,
    systemctl: null,
    hints,
  };
};

/**
 * Writes the socket unit (when there is one) and the daemon unit, then has
 * systemctl enable and start them.
 *
 * @param {ServiceOptions} options - The install options
 * @param
 * {{ path: string, unit: string, socketPath: string, socketUnit: string | null }}
 * units - The units and where they go
 * @returns
 * {Promise<{ file: 'created' | 'updated' | 'unchanged', socketFile: 'created' | 'updated' | 'unchanged' | null, systemctl: SystemctlResult }>}
 * What happened to each file, and what systemctl did
 */
const writeUnits = async (options, { path, unit, socketPath, socketUnit }) => {
  /** @type {'created' | 'updated' | 'unchanged' | null} */
  let socketFile = null;

  if (socketUnit) {
    socketFile = await writeUnit(socketPath, socketUnit);
  }

  const file = await writeUnit(path, unit);
  const systemctl = await enableUnit({
    scope: options.scope,
    start: options.start ?? true,
    restart: file !== 'unchanged',
    socketFile,
    env: options.env,
  });

  return { file, socketFile, systemctl };
};

/**
 * Writes (or prints) the systemd units and enables them: vespiary.service
 * and, when systemd can bind `listen`, vespiary.socket. Never escalates: a
 * system unit needs this process to already be root, otherwise it explains
 * the exact commands to run. As root it also installs the agent launcher
 * units.
 *
 * @param {ServiceOptions} options - The install options
 * @returns {Promise<ServiceResult>} What was written and what systemctl did
 */
export const installService = async options => {
  const { scope, env } = options;
  const account = await systemAccount(options);
  const path = unitPath(scope, env);
  const socketPath = unitPath(scope, env, SOCKET_UNIT);
  const listenStream = socketListenStream(options.listen);
  const socketUnit = listenStream ? renderSocketUnit(listenStream) : null;

  if (scope === 'system' && !options.print && process.getuid?.() !== 0) {
    throw invalid(
      `writing ${path} needs root. Run this as root to also install the agent launcher, or: ${sudoInstallCommand({ path, socketPath: socketUnit ? socketPath : null })}`
    );
  }

  const { unit, hints } = await prepareUnit(
    options,
    account,
    socketUnit !== null
  );

  if (options.print) {
    return printedResult({ scope, path, unit, socketPath, socketUnit, hints });
  }

  const { file, socketFile, systemctl } = await writeUnits(options, {
    path,
    unit,
    socketPath,
    socketUnit,
  });

  if (!socketUnit) {
    const stale = await staleSocketHints(scope, socketPath);

    hints.push(...stale);
  }

  if (!systemctl.ok) {
    hints.push(
      `systemd is not usable here (${systemctl.detail}); start the daemon with \`vespiary daemon\` instead`
    );
  }

  if (scope === 'user') {
    const linger = await lingerHints();

    hints.push(...linger);
  }

  const socket =
    socketUnit && socketFile
      ? { path: socketPath, unit: socketUnit, file: socketFile }
      : null;

  return { scope, path, unit, file, socket, systemctl, hints };
};
