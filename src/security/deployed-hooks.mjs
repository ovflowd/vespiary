import { constants } from 'node:fs';
import { access, readdir, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { pathExists } from '#core/file-entry.mjs';
import { readJsonFile } from '#core/fs.mjs';
import { currentUserName, runCommand } from '#core/process.mjs';
import { shellJoin } from '#core/shell.mjs';

import { GATE_CONFIG_FILE } from './constants.mjs';
import { gateConfigSchema } from './gate-config.mjs';
import { claudeGateSettings, gateHookArgv } from './gate.mjs';
import { hookEntry, hookPaths } from './hook-entry.mjs';

/** @import { BuildOptions } from '#providers/types.d.ts' */

export const RECOVERY =
  'Restore trusted ownership and permissions on the daemon bin links and their targets, run sudo systemctl restart vespiary (systemctl --user restart vespiary for a user service), then vespiary orchestrator restart and vespiary doctor.';

const JOB_SETTINGS = 'claude-settings.json';

/** @typedef {{gate:string|null,statusLine:string|null}} Commands */

/**
 * @param {Pick<BuildOptions,'gateCommand'|'statusLine'>} build - Launch options
 * @returns {Commands} Exactly the strings passed to the shell
 */
export const commandsOf = build => ({
  gate: build.gateCommand ? shellJoin(build.gateCommand) : null,
  statusLine: build.statusLine ? shellJoin(build.statusLine.argv) : null,
});

/**
 * Accept only shellJoin's literal words. No shell, expansion or evaluation.
 * @param {string} command - A deployed command
 * @returns {string[]} Literal arguments
 */
const words = command => {
  const args =
    command
      .match(/(?:'[^']*'|\\'|[\w@%+=:,./-]+)+/g)
      ?.map(word =>
        word.replaceAll(/'([^']*)'|\\'/g, (_, literal) => literal ?? "'")
      ) ?? [];
  if (
    shellJoin(args) !== command ||
    !isAbsolute(args[0] ?? '') ||
    !isAbsolute(args[1] ?? '')
  ) {
    throw new Error('Invalid hook command');
  }
  return args;
};

/**
 * Check search permission on the directories too when doctor is running as
 * someone else. Only the fixed system id utility receives the configured user.
 * @param {string} path - A hook executable
 * @param {string|null} user - Execution account
 */
const executable = async (path, user) => {
  const file = await stat(path);
  if (!file.isFile()) {
    throw new Error(`${path} is not a regular file`);
  }
  if (!user || user === currentUserName()) {
    await access(path, constants.X_OK);
    return;
  }
  const [uid, groups] = await Promise.all(
    ['-u', '-G'].map(flag => runCommand('/usr/bin/id', [flag, '--', user]))
  );
  if (uid?.code !== 0 || groups?.code !== 0) {
    throw new Error(`Cannot check ${path} as ${user}`);
  }
  const gids = new Set(groups.stdout.trim().split(/\s+/).map(Number));
  const resolved = await realpath(path);
  for (const start of new Set([path, resolved])) {
    let dir = start;
    for (;;) {
      const info = await stat(dir);
      let shift = gids.has(info.gid) ? 3 : 0;
      if (info.uid === Number(uid.stdout)) {
        shift = 6;
      }
      if (!(info.mode & (1 << shift))) {
        throw new Error(`${path} is not executable by ${user} at ${dir}`);
      }
      if (dirname(dir) === dir) {
        break;
      }
      dir = dirname(dir);
    }
  }
};

/**
 * @param {string|null} user - Daemon account
 * @returns {Promise<number | undefined>}
 * The daemon user's UID, if the platform exposes one.
 */
const daemonUid = async user => {
  if (!user || user === currentUserName()) {
    return process.getuid?.();
  }
  const id = await runCommand('/usr/bin/id', ['-u', '--', user]);
  if (id.code !== 0 || !/^\d+$/.test(id.stdout.trim())) {
    throw new Error(`Cannot determine uid of ${user}`);
  }
  return Number(id.stdout);
};

/**
 * @typedef {{home:string, scope:'job'|'orchestrator', expected?:Commands, user?:string|null, daemon?:string|null, approvalTimeoutSec?:number}} Inspection
 */

/**
 * @param {any} settings - Deployed JSON
 * @param {string} path - Settings file
 * @param {Inspection} options - Independent launch expectations
 */
const validateSettings = async (
  settings,
  path,
  { home, scope, expected, approvalTimeoutSec }
) => {
  const configFile = join(home, GATE_CONFIG_FILE);
  const stored = await readJsonFile(configFile);
  const config = gateConfigSchema.parse(stored ?? {});
  const argv = gateHookArgv({ scope, configFile });
  const gate = expected ? expected.gate !== null : config.enabled;
  const required = gate
    ? claudeGateSettings({
        argv,
        approvalTimeoutSec: approvalTimeoutSec ?? config.approvalTimeoutSec,
      }).hooks.PreToolUse
    : undefined;
  if (
    !isDeepStrictEqual(settings.hooks?.PreToolUse, required) ||
    (gate && settings.disableAllHooks !== false) ||
    (expected && expected.gate !== (gate ? shellJoin(argv) : null))
  ) {
    throw new Error(
      'Invalid fail-closed gate: expected the synchronous gate command, matcher, timeout and onFailure: block'
    );
  }
  validateStatus(settings, path, { home, scope, expected });
};

/**
 * @param {any} settings - Deployed JSON
 * @param {string} path - Settings file
 * @param {Inspection} options - Independent launch expectations
 */
const validateStatus = (settings, path, { home, scope, expected }) => {
  const status = settings.statusLine?.command ?? null;
  if (
    (expected && expected.statusLine !== status) ||
    (settings.statusLine &&
      (scope !== 'orchestrator' ||
        settings.statusLine.type !== 'command' ||
        status !==
          shellJoin([
            ...hookPaths(home),
            'status-line',
            '--out',
            join(dirname(path), 'status-line.json'),
          ])))
  ) {
    throw new Error('Invalid status line');
  }
};

/**
 * @param {any} settings - Deployed JSON
 * @param {Inspection} options - Execution accounts
 */
const inspectCommands = async (settings, options) => {
  const commands = [
    settings.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command,
    settings.statusLine?.command,
  ];
  for (const command of commands) {
    if (!command) {
      continue;
    }
    for (const target of words(command).slice(0, 2)) {
      await executable(target, options.user ?? null);
    }
  }
  if (commands.some(Boolean)) {
    const uid = await daemonUid(options.daemon ?? null);
    hookEntry(options.home, 'inspect', uid);
  }
};

/**
 * @param {string} path - Claude settings
 * @param {Inspection} options - Launch context
 * @returns {Promise<string|null>} A diagnostic on failure
 */
export const hookProblem = async (path, options) => {
  try {
    const settings = await readJsonFile(path);
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      throw new Error('Missing or invalid settings');
    }
    await inspectCommands(settings, options);
    await validateSettings(settings, path, options);
    return null;
  } catch (error) {
    return `${path}: ${/** @type {Error} */ (error).message}`;
  }
};

/**
 * @param {NodeJS.ErrnoException} error - Directory read error
 * @returns {never[]} No sessions yet
 */
const missingDirectory = error => {
  if (error.code !== 'ENOENT') {
    throw error;
  }
  return [];
};

/**
 * @param {string} home - Daemon home
 * @returns {Promise<string[]>}
 * The daemon directories whose hooks may need updating.
 */
const orchestratorDirs = async home => {
  const dirs = [join(home, 'orchestrator')];
  const others = join(home, 'orchestrators');
  const entries = await readdir(others, { withFileTypes: true }).catch(
    missingDirectory
  );
  for (const dir of entries) {
    if (dir.isDirectory()) {
      dirs.push(join(others, dir.name));
    }
  }
  return dirs;
};

/**
 * @param {string} home - Daemon home
 * @param {string|null} user - Daemon account
 */
const preflight = async (home, user) => {
  // An unsafe bin directory can prevent even the first settings file
  // from being written. Diagnose that failure before a session exists.
  const binExists = await pathExists(join(home, 'bin'));
  if (binExists) {
    const uid = await daemonUid(user);
    hookEntry(home, 'preflight', uid);
  }
};

/**
 * Whether a job has no settings because its agent has ended. They go first, and
 * its state when the work is saved.
 *
 * @param {string} dir - The job's folder
 * @param {string} file - Its state
 * @param {any} state - What that said before
 * @returns {Promise<boolean>} False while the agent needs them
 */
const hasEnded = async (dir, file, state) => {
  const settings = await pathExists(join(dir, JOB_SETTINGS));
  if (settings) {
    return false;
  }
  const now = await readJsonFile(file);
  const status = await pathExists(join(dir, 'status.json'));

  return status || now?.phase !== 'launched' || now.attempt !== state.attempt;
};

/**
 * @param {string} home - Daemon home
 * @param {string|null} user - Daemon account
 * @param {string|null} agent - Isolated job account
 * @returns {Promise<string[]>} Problems in the settings of running jobs
 */
const jobProblems = async (home, user, agent) => {
  const problems = [];
  const states = join(home, 'executor');
  const names = await readdir(states).catch(missingDirectory);
  for (const name of names) {
    if (!name.endsWith('.json')) {
      continue;
    }
    const file = join(states, name);
    const state = await readJsonFile(file);
    if (state?.phase !== 'launched' || state.job?.provider !== 'claude') {
      continue;
    }
    const dir = join(home, 'jobs', name.slice(0, -5));
    const problem = await hookProblem(join(dir, JOB_SETTINGS), {
      home,
      scope: 'job',
      expected: state.hookCommands,
      user: agent ?? user,
      daemon: user,
    });
    if (!problem) {
      continue;
    }
    const ended = await hasEnded(dir, file, state);
    if (!ended) {
      problems.push(problem);
    }
  }

  return problems;
};

/**
 * @param {string} home - Daemon home
 * @param {string|null} user - Daemon account
 * @param {string|null} agent - Isolated job account
 * @returns {Promise<string[]>} Problems in deployed settings
 */
export const deployedProblems = async (home, user, agent) => {
  const problems = [];
  try {
    await preflight(home, user);
    const dirs = await orchestratorDirs(home);
    for (const dir of dirs) {
      const path = join(dir, '.vespiary', 'orchestrator-claude-settings.json');
      const exists = await pathExists(path);
      if (exists) {
        const problem = await hookProblem(path, {
          home,
          scope: 'orchestrator',
          user,
          daemon: user,
        });
        if (problem) {
          problems.push(problem);
        }
      }
    }
    const jobs = await jobProblems(home, user, agent);
    problems.push(...jobs);
  } catch (error) {
    problems.push(/** @type {Error} */ (error).message);
  }
  return problems;
};
