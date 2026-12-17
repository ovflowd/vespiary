import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { CLI_ENTRY, systemdQuote } from '#core/shell.mjs';

import {
  AGENT_HIDDEN,
  AGENT_HIDDEN_DOTFILES,
  AGENT_READ_ONLY,
  AGENT_SANDBOX,
  AGENT_SERVICE_UNIT,
  AGENT_SOCKET_UNIT,
  AGENT_UNIT_DOCS,
  AGENT_USER,
  SYSTEM_BIN_DIRS,
  SYSTEM_HARDENING,
  SYSTEM_UNIT_DIR,
  UNIT_DOCS,
  UNIT_NAME,
} from './constants.mjs';

/**
 * @import {
 *   AgentUnitOptions,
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
  const escaped = `${name}=${value}`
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
 * @returns {string} The quoted command line
 */
const execLine = (options, args) =>
  [options.nodePath ?? process.execPath, options.entry ?? CLI_ENTRY, ...args]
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
 * Renders the daemon unit. `KillMode=process` is deliberate: jobs and the tmux
 * orchestrator are separate processes that must survive a daemon stop or
 * restart (they are reattached on start), so only the daemon's main process
 * is signalled. network-online.target exists only in the system manager; a
 * user unit relies on the daemon's own retries.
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
      ? ['After=network-online.target', 'Wants=network-online.target']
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
 * The launcher socket: only the daemon's user may connect (the agent user is
 * in its group), and each connection starts one job's wrapper.
 *
 * @param {AgentUnitOptions} options - The launcher options
 * @returns {string[]} The socket unit's lines
 */
const agentSocketLines = options => [
  '[Unit]',
  'Description=Vespiary agent launcher (starts jobs as the agent user)',
  `Documentation=${AGENT_UNIT_DOCS}`,
  '',
  '[Socket]',
  'ListenStream=/run/vespiary-agent/launch.sock',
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
 * The per-connection job service, run as the agent user with the daemon's
 * secrets and the daemon user's dotfiles hidden.
 *
 * @param {AgentUnitOptions} options - The launcher options
 * @returns {string[]} The service unit's lines
 */
const agentServiceLines = options => [
  '[Unit]',
  'Description=Vespiary job (as the agent user)',
  `Documentation=${AGENT_UNIT_DOCS}`,
  'CollectMode=inactive-or-failed',
  '',
  '[Service]',
  'Type=simple',
  `User=${AGENT_USER}`,
  `Group=${options.group}`,
  environmentLine('VESPIARY_HOME', options.home),
  environmentLine(
    'PATH',
    options.path ??
      defaultServicePath(options.userHome, options.nodePath ?? process.execPath)
  ),
  environmentLine('NODE_ENV', 'production'),
  `ExecStart=${execLine(options, ['exec-wrapper', '--socket'])}`,
  'StandardInput=socket',
  'StandardOutput=journal',
  'StandardError=journal',
  'UMask=0007',
  'KillMode=control-group',
  'TimeoutStopSec=30',
  '',
  ...AGENT_SANDBOX.toSpliced(1, 0, 'PrivateTmp=yes'),
  ...AGENT_HIDDEN.map(names =>
    pathsLine('InaccessiblePaths', options.home, names)
  ),
  pathsLine('InaccessiblePaths', options.userHome, AGENT_HIDDEN_DOTFILES),
  'InaccessiblePaths=-/run/vespiary-agent',
  pathsLine('ReadOnlyPaths', options.userHome, AGENT_READ_ONLY),
  '',
];

/**
 * The agent launcher (deploy/systemd/vespiary-agent.socket and
 * vespiary-agent@.service) for a system install.
 *
 * @param {AgentUnitOptions} options - The launcher options
 * @returns {Record<string, string>} Unit file name → text
 */
export const renderAgentUnits = options => ({
  [AGENT_SOCKET_UNIT]: agentSocketLines(options).join('\n'),
  [AGENT_SERVICE_UNIT]: agentServiceLines(options).join('\n'),
});

/**
 * Where the daemon unit goes.
 *
 * @param {ServiceScope} scope - User or system unit
 * @param {NodeJS.ProcessEnv} env - The environment, for XDG_CONFIG_HOME
 * @returns {string} The unit file path
 */
export const unitPath = (scope, env) => {
  if (scope === 'system') {
    return join(SYSTEM_UNIT_DIR, UNIT_NAME);
  }

  const configHome =
    env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config');

  return join(configHome, 'systemd', 'user', UNIT_NAME);
};
