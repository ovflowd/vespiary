import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { isNotFound } from '#core/file-entry.mjs';
import { formatHost } from '#core/net.mjs';
import { CLI_ENTRY, systemdQuote, unitText } from '#core/shell.mjs';
import {
  DEFAULT_AGENT_SOCKET,
  JOBS_CPU_WEIGHT,
  REVIEW_SOCKET_NAME,
} from '#executor/constants.mjs';
import { NO_DEBUG_SIGNAL } from '#executor/debug-signal.mjs';
import { JOBS_SLICE } from '#executor/give-way.mjs';
import { unitLimits } from '#executor/limits.mjs';

import { renderCapacityUnits } from './capacity-units.mjs';
import {
  AGENT_HIDDEN,
  AGENT_HIDDEN_DOTFILES,
  AGENT_READ_ONLY,
  AGENT_SANDBOX,
  AGENT_SERVICE_UNIT,
  AGENT_SOCKET_UNIT,
  AGENT_UNIT_DOCS,
  AGENT_USER,
  AGENT_WRITABLE,
  REVIEW_SERVICE_UNIT,
  REVIEW_SHOWN,
  REVIEW_SOCKET_UNIT,
  REVIEW_UNIT_DOCS,
  REVIEW_USER,
  SOCKET_UNIT,
  SYSTEM_BIN_DIRS,
  SYSTEM_HARDENING,
  SYSTEM_UNIT_DIR,
  UNIT_DOCS,
  UNIT_NAME,
} from './constants.mjs';

/**
 * @import {
 *   AgentUnitOptions,
 *   ListenAddress,
 *   ServiceScope,
 *   UnitOptions,
 * } from './types.d.ts'
 */

/**
 * An `Environment=` line, quoted as a whole in double quotes (`%` still needs
 * doubling).
 *
 * @param {string} name - The variable
 * @param {string} value - Its value
 * @returns {string} The unit line
 */
const environmentLine = (name, value) => {
  const escaped = unitText(`${name}=${value}`)
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('%', '%%');

  return `Environment="${escaped}"`;
};

/**
 * The PATH the daemon (and the agents it launches) gets: Node's own directory
 * first, then the usual per-user and system bin directories, since systemd
 * starts services with a minimal PATH.
 *
 * @param {string} userHome - The home of the account the daemon runs as
 * @param {string} nodePath - The Node binary
 * @returns {string} The PATH value
 */
export const defaultServicePath = (userHome, nodePath) =>
  [
    ...new Set([
      dirname(nodePath),
      join(userHome, '.local', 'bin'),
      join(userHome, '.opencode', 'bin'),
      ...SYSTEM_BIN_DIRS,
    ]),
  ].join(':');

/**
 * The `ExecStart=` command line of a Vespiary entry point.
 *
 * @param {{ nodePath?: string, entry?: string }} options - The Node binary and
 * the CLI entry, defaulting to this process's
 * @param {string[]} args - The CLI arguments
 * @param {string[]} [nodeArgs] - Options of Node itself
 * @returns {string} The quoted command line
 */
const execLine = (options, args, nodeArgs = []) =>
  [
    options.nodePath ?? process.execPath,
    ...nodeArgs,
    options.entry ?? CLI_ENTRY,
    ...args,
  ]
    .map(systemdQuote)
    .join(' ');

/**
 * The `[Service]` environment of the daemon unit.
 *
 * @param {UnitOptions} options - The unit options
 * @param {{ system: boolean, userHome: string, agentUser: string | null }}
 * resolved - The scope and the resolved home and agent user
 * @returns {string[]} The `Environment=` lines
 */
const serviceEnvironment = (options, { system, userHome, agentUser }) => [
  environmentLine('VESPIARY_HOME', options.home),
  ...(options.configFile
    ? [environmentLine('VESPIARY_CONFIG', options.configFile)]
    : []),
  ...(system ? [environmentLine('HOME', userHome)] : []),
  environmentLine(
    'PATH',
    options.path ??
      defaultServicePath(userHome, options.nodePath ?? process.execPath)
  ),
  environmentLine('NODE_ENV', 'production'),
  ...(agentUser ? [environmentLine('VESPIARY_AGENT_USER', agentUser)] : []),
];

/**
 * The `ListenStream=` of vespiary.socket for the `listen` setting. systemd
 * binds only IP literals, so `localhost` becomes 127.0.0.1 (Node would bind
 * ::1 as well), and a host name or a random port (0) gets no socket unit.
 *
 * @param {ListenAddress} listen - The `listen` setting
 * @returns {string | null} The address, or null when systemd cannot bind it
 */
export const socketListenStream = ({ host, port }) => {
  const address = host === 'localhost' ? '127.0.0.1' : host;

  if (port === 0 || isIP(address) === 0) {
    return null;
  }

  return `${formatHost(address)}:${port}`.replaceAll('%', '%%');
};

/**
 * Renders vespiary.socket: systemd binds the daemon's address and hands it
 * over at each start, so the port stays taken while the daemon restarts or
 * is upgraded (no other local process can grab it) and connections wait in
 * its queue instead of being refused. The same unit serves user and system
 * installs.
 *
 * @param {string} listenStream - The address, from `socketListenStream`
 * @returns {string} The unit file
 */
export const renderSocketUnit = listenStream =>
  [
    '[Unit]',
    'Description=Vespiary API socket (kept open across daemon restarts)',
    `Documentation=${UNIT_DOCS}`,
    '',
    '[Socket]',
    `ListenStream=${listenStream}`,
    // Like Node binding `::`: IPv4 connections too.
    ...(listenStream.startsWith('[::]:') ? ['BindIPv6Only=both'] : []),
    '',
    '[Install]',
    'WantedBy=sockets.target',
    '',
  ].join('\n');

/**
 * Renders the daemon unit. `KillMode=process` is deliberate: jobs and the tmux
 * orchestrator are separate processes that must survive a daemon stop or
 * restart (they are reattached on start), so only the daemon's main process
 * is signalled. network-online.target and postgresql.service, whose order
 * counts only where it is installed, exist only in the system manager; a user
 * unit relies on the daemon's own retries.
 *
 * @param {UnitOptions} options - The unit options
 * @returns {string} The unit file
 */
export const renderUnit = options => {
  const system = options.scope === 'system';
  const userHome = options.userHome ?? homedir();
  const agentUser = system ? (options.agentUser ?? null) : null;
  const runAs =
    system && options.user
      ? [`User=${options.user}`, `Group=${options.user}`]
      : [];
  const lines = [
    '[Unit]',
    'Description=Vespiary agent orchestrator',
    `Documentation=${UNIT_DOCS}`,
    ...(system
      ? [
          'After=network-online.target postgresql.service',
          'Wants=network-online.target',
        ]
      : []),
    ...(options.socket
      ? [`Requires=${SOCKET_UNIT}`, `After=${SOCKET_UNIT}`]
      : []),
    '',
    '[Service]',
    'Type=simple',
    ...runAs,
    ...serviceEnvironment(options, { system, userHome, agentUser }),
    ...(system ? ['WorkingDirectory=~'] : []),
    `ExecStart=${execLine(options, ['daemon'])}`,
    'Restart=on-failure',
    'RestartSec=5',
    'TimeoutStopSec=30',
    'KillMode=process',
    'KillSignal=SIGTERM',
    agentUser ? 'UMask=0007' : 'UMask=0077',
    ...(system ? SYSTEM_HARDENING : []),
    '',
    '[Install]',
    `WantedBy=${system ? 'multi-user.target' : 'default.target'}`,
    '',
  ];

  return lines.join('\n');
};

/**
 * A path directive such as `InaccessiblePaths=` for names under `dir`, each
 * optional (`-`: a missing one is skipped).
 *
 * @param {string} directive - The directive name
 * @param {string} dir - The directory the names are in
 * @param {readonly string[]} names - The entries
 * @returns {string} The unit line
 */
const pathsLine = (directive, dir, names) =>
  `${directive}=${names.map(name => systemdQuote(`-${join(dir, name)}`)).join(' ')}`;

/**
 * systemd mounts the folders of the agent CLIs read-only, and a data directory
 * in one of them with it: what jobs write there is opened again.
 *
 * @param {AgentUnitOptions} options - The launcher options
 * @returns {string[]} The line, none for a data directory elsewhere
 */
const writableLines = ({ home, userHome }) =>
  AGENT_READ_ONLY.some(name =>
    `${home}/`.startsWith(`${join(userHome, name)}/`)
  )
    ? [pathsLine('ReadWritePaths', home, AGENT_WRITABLE)]
    : [];

/**
 * A launcher socket: only the daemon's user may connect (the users of the
 * launchers are in its group), and each connection starts one wrapper.
 *
 * @param {AgentUnitOptions} options - The launcher options
 * @param {{ description: string, docs: string, path: string }} launcher - Which
 * launcher
 * @returns {string[]} The socket unit's lines
 */
const launcherSocketLines = (options, { description, docs, path }) => [
  '[Unit]',
  `Description=${description}`,
  `Documentation=${docs}`,
  '',
  '[Socket]',
  `ListenStream=${path}`,
  `SocketUser=${options.user}`,
  `SocketGroup=${options.group}`,
  'SocketMode=0600',
  'DirectoryMode=0755',
  'Accept=yes',
  'MaxConnections=256',
  '',
  '[Install]',
  'WantedBy=sockets.target',
  '',
];

/**
 * Keeps what runs in a unit from the port of the daemon's API: at every
 * address, for TCP and UDP. systemd has no rule for a random port.
 *
 * @param {number} port - The port in the `listen` setting
 * @returns {string[]} The line, none for port 0
 */
export const portRule = port => (port ? [`SocketBindDeny=${port}`] : []);

/**
 * The per-connection service of a launcher, with the daemon's secrets and the
 * daemon user's dotfiles hidden.
 *
 * @param {AgentUnitOptions} options - The launcher options
 * @param {{ description: string, docs: string, identity: string[],
 * files: string[] }} launcher - What it is, who it runs as, and what else it
 * does with files
 * @returns {string[]} The service unit's lines
 */
const launcherServiceLines = (
  options,
  { description, docs, identity, files }
) => [
  '[Unit]',
  `Description=${description}`,
  `Documentation=${docs}`,
  'CollectMode=inactive-or-failed',
  '',
  '[Service]',
  'Type=simple',
  'Slice=vespiary-agents.slice',
  ...unitLimits(options.limits),
  ...(!options.limits?.memoryMax
    ? [`MemoryMax=${options.poolJobMax ?? '37%'}`]
    : []),
  ...identity,
  environmentLine('VESPIARY_HOME', options.home),
  environmentLine(
    'PATH',
    options.path ??
      defaultServicePath(options.userHome, options.nodePath ?? process.execPath)
  ),
  environmentLine('NODE_ENV', 'production'),
  // Jobs share a user. Node's option and the limit help keep the memory of a
  // job's wrapper from other jobs.
  `ExecStart=${execLine(options, ['exec-wrapper', '--socket'], [NO_DEBUG_SIGNAL])}`,
  'LimitCORE=0',
  'StandardInput=socket',
  'StandardOutput=journal',
  'StandardError=journal',
  'UMask=0007',
  'KillMode=control-group',
  'TimeoutStopSec=30',
  '',
  ...AGENT_SANDBOX.toSpliced(1, 0, 'PrivateTmp=yes'),
  ...portRule(options.port),
  ...AGENT_HIDDEN.map(names =>
    pathsLine('InaccessiblePaths', options.home, names)
  ),
  pathsLine('InaccessiblePaths', options.userHome, AGENT_HIDDEN_DOTFILES),
  // No job needs the socket of the machine's PostgreSQL, where the daemon's
  // database may be.
  'InaccessiblePaths=-/run/vespiary-agent -/run/dbus -/run/postgresql',
  ...files,
  '',
];

/**
 * @param {AgentUnitOptions} options - The launcher options
 * @returns {string[]} The agent service unit's lines
 */
const agentServiceLines = options =>
  launcherServiceLines(options, {
    description: 'Vespiary job (as the agent user)',
    docs: AGENT_UNIT_DOCS,
    identity: [`User=${AGENT_USER}`, `Group=${options.group}`],
    files: [
      pathsLine('ReadOnlyPaths', options.userHome, AGENT_READ_ONLY),
      ...writableLines(options),
    ],
  });

/**
 * The data directory is an empty one of the unit's own, with only the folders
 * of the agent CLIs and of Vespiary's helper programs put back, so that nothing
 * added there later shows up. The daemon's group is for the way through the
 * folders above it.
 *
 * @param {AgentUnitOptions} options - The launcher options
 * @returns {string[]} The review service unit's lines
 */
const reviewServiceLines = options =>
  launcherServiceLines(options, {
    description: 'Vespiary review (as the review user)',
    docs: REVIEW_UNIT_DOCS,
    identity: [
      `User=${REVIEW_USER}`,
      `Group=${REVIEW_USER}`,
      `SupplementaryGroups=${options.group}`,
    ],
    files: [
      `TemporaryFileSystem=${systemdQuote(`${options.home}:ro`)}`,
      pathsLine('BindReadOnlyPaths', options.home, REVIEW_SHOWN),
      pathsLine('ReadOnlyPaths', options.userHome, AGENT_READ_ONLY),
    ],
  });

/**
 * The agent launcher (deploy/systemd/vespiary-agent.socket and
 * vespiary-agent@.service) for a system install.
 *
 * @param {AgentUnitOptions} options - The launcher options
 * @returns {Record<string, string>} Unit file name → text
 */
export const renderAgentUnits = options => ({
  ...renderCapacityUnits(options.user),
  [JOBS_SLICE]: `[Unit]\nDescription=Vespiary jobs and runners, which give way to other programs\n\n[Slice]\nCPUWeight=${JOBS_CPU_WEIGHT}\n`,
  'vespiary-agents.slice': `[Unit]\nDescription=Vespiary job memory pool\n\n[Slice]\nMemoryMax=${options.poolMax ?? '75%'}\n\n[Install]\nWantedBy=multi-user.target\n`,
  [AGENT_SOCKET_UNIT]: launcherSocketLines(options, {
    description: 'Vespiary agent launcher (starts jobs as the agent user)',
    docs: AGENT_UNIT_DOCS,
    path: DEFAULT_AGENT_SOCKET,
  }).join('\n'),
  [AGENT_SERVICE_UNIT]: agentServiceLines(options).join('\n'),
});

/**
 * The review launcher (deploy/systemd/vespiary-review.socket and
 * vespiary-review@.service), for a system install whose admin made the review
 * user.
 *
 * @param {AgentUnitOptions} options - The launcher options
 * @returns {Record<string, string>} Unit file name → text
 */
export const renderReviewUnits = options => ({
  [REVIEW_SOCKET_UNIT]: launcherSocketLines(options, {
    description: 'Vespiary review launcher (for the review user)',
    docs: REVIEW_UNIT_DOCS,
    path: join(dirname(DEFAULT_AGENT_SOCKET), REVIEW_SOCKET_NAME),
  }).join('\n'),
  [REVIEW_SERVICE_UNIT]: reviewServiceLines(options).join('\n'),
});

/**
 * Where a unit of the daemon goes.
 *
 * @param {ServiceScope} scope - User or system unit
 * @param {NodeJS.ProcessEnv} env - The environment, for XDG_CONFIG_HOME
 * @param {string} [name] - The unit, vespiary.service by default
 * @returns {string} The unit file path
 */
export const unitPath = (scope, env, name = UNIT_NAME) => {
  if (scope === 'system') {
    return join(SYSTEM_UNIT_DIR, name);
  }

  const configHome =
    env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config');

  return join(configHome, 'systemd', 'user', name);
};

/**
 * @param {string} unit - Unit file
 * @param {string} name - A variable that holds an absolute path
 * @returns {string | undefined} The path, or undefined when the unit has none
 */
const unitVariable = (unit, name) => {
  const found =
    new RegExp(`^Environment="${name}=(/.*)"$`, 'm').exec(unit) ??
    new RegExp(`^Environment=${name}=(/\\S*)$`, 'm').exec(unit);

  return found?.[1].replaceAll(/\\(["\\])/g, '$1').replaceAll('%%', '%');
};

/**
 * What the installed daemon unit says of its data directory, config file and
 * account, as environmentLine writes them.
 *
 * @param {ServiceScope} scope - Unit scope
 * @param {NodeJS.ProcessEnv} env - Installer environment
 * @returns {Promise<{ home?: string, config?: string, user?: string } | null>}
 * What it names, or null when there is no unit
 */
export const installedUnit = async (scope, env) => {
  try {
    const unit = await readFile(unitPath(scope, env), 'utf8');

    return {
      home: unitVariable(unit, 'VESPIARY_HOME'),
      config: unitVariable(unit, 'VESPIARY_CONFIG'),
      user: /^User=(\S+)$/m.exec(unit)?.[1],
    };
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }

    return null;
  }
};

/** Recover the data directory from the installed unit.
 * @param {ServiceScope} scope - Unit scope
 * @param {NodeJS.ProcessEnv} env - Installer environment
 * @returns {Promise<string | undefined>} The directory if the unit declares one.
 */
export const installedHome = async (scope, env) => {
  if (env.VESPIARY_HOME || env.VESPIARY_CONFIG) {
    return undefined;
  }
  const unit = await installedUnit(scope, env);
  return unit?.home;
};

/**
 * The config file an installed unit names, which a repeated install has to keep:
 * without it the daemon would start with the config of its data directory, or
 * with the defaults.
 *
 * @param {ServiceScope} scope - Unit scope
 * @param {NodeJS.ProcessEnv} env - Installer environment
 * @param {string} [home] - The data directory named, if any
 * @returns {Promise<string | undefined>} The file, unless another data directory
 * is named
 */
export const installedConfig = async (scope, env, home) => {
  const unit = await installedUnit(scope, env);

  return !home || home === unit?.home ? unit?.config : undefined;
};
