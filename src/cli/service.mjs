import { mkdir, readFile, stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';

import { invalid } from '#core/errors.mjs';
import { isNotFound, writeFileAtomic } from '#core/fs.mjs';
import { commandFailure, runCommand } from '#core/process.mjs';

import {
  AGENT_SOCKET_UNIT,
  AGENT_USER,
  LINGER_DIR,
  SYSTEM_UNIT_DIR,
  UNIT_NAME,
} from './constants.mjs';
import { renderAgentUnits, renderUnit, unitPath } from './systemd.mjs';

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
 * {{ home: string, user: string, userHome: string, env: NodeJS.ProcessEnv, print?: boolean }}
 * options - The daemon's home, its account and that account's home; `print`
 * skips the install
 * @returns {Promise<string[]>} Hints for the admin
 */
const installAgentLauncher = async ({ home, user, userHome, env, print }) => {
  if (print) {
    return [];
  }

  const group = user;
  const units = renderAgentUnits({ home, user, group, userHome });

  for (const [name, text] of Object.entries(units)) {
    await writeUnit(join(SYSTEM_UNIT_DIR, name), text);
  }

  const enabled = await runSystemctl(
    [['daemon-reload'], ['enable', '--now', AGENT_SOCKET_UNIT]],
    env
  );

  if (!enabled.ok) {
    return [`could not enable ${AGENT_SOCKET_UNIT} (${enabled.detail})`];
  }

  const exists = await agentUserExists(env);

  return exists
    ? []
    : [
        `jobs run as the agent user once it exists: useradd --system --no-create-home --home-dir /nonexistent --gid ${group} --shell /usr/sbin/nologin ${AGENT_USER}, then run this again`,
      ];
};

/**
 * Enables (and starts or restarts) the daemon unit.
 *
 * @param
 * {{ scope: ServiceScope, start: boolean, restart: boolean, env: NodeJS.ProcessEnv }}
 * options - The scope, whether to start it, whether it changed and the
 * environment
 * @returns {Promise<SystemctlResult>} What systemctl did
 */
const enableUnit = ({ scope, start, restart, env }) => {
  const scopeArgs = scope === 'user' ? ['--user'] : [];
  const steps = [
    [...scopeArgs, 'daemon-reload'],
    [...scopeArgs, 'enable', UNIT_NAME],
  ];

  if (start) {
    steps.push([...scopeArgs, restart ? 'restart' : 'start', UNIT_NAME]);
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
 * @returns {Promise<{ unit: string, hints: string[] }>} The unit and the hints
 */
const prepareSystemUnit = async (options, { user, userHome }) => {
  const { env, home } = options;
  const hints = await installAgentLauncher({
    home,
    user,
    userHome,
    env,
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
 * @returns {Promise<{ unit: string, hints: string[] }>} The unit and the hints
 */
const prepareUnit = async (options, account) => {
  if (account) {
    return prepareSystemUnit(options, account);
  }

  const unit = renderUnit({
    scope: options.scope,
    home: options.home,
    configFile: options.configFile,
  });

  return { unit, hints: [] };
};

/**
 * Writes (or prints) the systemd unit and enables it. Never escalates: a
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

  if (scope === 'system' && !options.print && process.getuid?.() !== 0) {
    throw invalid(
      `writing ${path} needs root. Run this as root to also install the agent launcher, or: vespiary install service --systemd-system --print | sudo tee ${path} >/dev/null && sudo systemctl daemon-reload && sudo systemctl enable --now ${UNIT_NAME}`
    );
  }

  const { unit, hints } = await prepareUnit(options, account);

  if (options.print) {
    return { scope, path, unit, file: 'printed', systemctl: null, hints };
  }

  const file = await writeUnit(path, unit);
  const systemctl = await enableUnit({
    scope,
    start: options.start ?? true,
    restart: file !== 'unchanged',
    env,
  });

  if (!systemctl.ok) {
    hints.push(
      `systemd is not usable here (${systemctl.detail}); start the daemon with \`vespiary daemon\` instead`
    );
  }

  if (scope === 'user') {
    const linger = await lingerHints();

    hints.push(...linger);
  }

  return { scope, path, unit, file, systemctl, hints };
};
