import { chmod, mkdir, readFile, rm, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { invalid, unavailable } from '#core/errors.mjs';
import { lstatOrNull } from '#core/fs.mjs';
import { commandFailure } from '#core/process.mjs';

import {
  SYSTEM_UPDATE_FILES,
  SYSTEM_UPDATE_TIMEOUT_MS,
  SYSTEM_UPDATE_UNIT,
  UPDATES_DOCS,
} from './constants.mjs';
import { HELPER_PROTOCOL } from './system-helper.mjs';
import { requestPath } from './system-updates.mjs';

/** @import { CommandResult } from '#core/types.d.ts' */

/**
 * The files the install copies as they are: the helper's source, the
 * modules it imports, and Node.js's release keys.
 */
const SOURCES = Object.freeze({
  helper: join(import.meta.dirname, 'system-helper.mjs'),
  helperNode: join(import.meta.dirname, 'system-helper-node.mjs'),
  helperRequest: join(import.meta.dirname, 'system-helper-request.mjs'),
  packageRelease: join(import.meta.dirname, 'package-release.mjs'),
  helperRelease: join(import.meta.dirname, 'system-helper-release.mjs'),
  provenance: join(import.meta.dirname, 'release-provenance.mjs'),
  keyring: join(import.meta.dirname, 'node-release-keys.asc'),
});

/** @typedef {Record<keyof typeof SOURCES, string>} HelperSources */

/**
 * @typedef {object} SystemInstallOptions
 * @property {string} user - The daemon's user, the only one polkit lets start
 * the unit
 * @property {number} uid - Its id, which must own the request file
 * @property {string} home - The daemon's data folder
 * @property {string} node - The Node.js binary, links resolved, root's own
 * @property {string} nodeLink - The same binary as found on PATH, links
 * unresolved: the one the unit runs and a Node.js update switches, so the
 * helper runs on the release it installed
 * @property {HelperSources} sources - What the install copies
 */

/**
 * @typedef {object} SystemInstallPlan
 * @property {{ path: string, mode: number, own: boolean }[]} dirs - Folders
 * to create; only the install's own get their mode set when they exist
 * @property {{ path: string, content: string, mode: number }[]} files -
 * Files to write
 * @property {string[][]} commands - Commands to run after
 */

/**
 * The oneshot unit that runs the helper as root. It is never enabled: only
 * the daemon starts it, when an approved upgrade is due.
 *
 * @param {string} node - The Node.js binary
 * @returns {string} The unit
 */
export const renderSystemUpdateUnit = node =>
  `# Written by \`vespiary install system-updates\`; \`--remove\` takes it out.
[Unit]
Description=Vespiary system package and Node.js upgrades
Documentation=${UPDATES_DOCS}
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=${node} ${SYSTEM_UPDATE_FILES.helper} ${SYSTEM_UPDATE_FILES.config}
TimeoutStartSec=${SYSTEM_UPDATE_TIMEOUT_MS / 60_000}min
UMask=0022
PrivateTmp=yes
ProtectHome=read-only
`;

/**
 * The polkit rule: the daemon's user may start the helper's unit, and that
 * is all. Any other unit, verb or user is left to the rules before it.
 *
 * @param {string} user - The daemon's user
 * @returns {string} The rule
 */
export const renderSystemUpdatePolkitRule = user =>
  `// Written by \`vespiary install system-updates\`. Lets ${user} start ${SYSTEM_UPDATE_UNIT}, and nothing else.
polkit.addRule(function (action, subject) {
  if (
    action.id === "org.freedesktop.systemd1.manage-units" &&
    action.lookup("unit") === "${SYSTEM_UPDATE_UNIT}" &&
    action.lookup("verb") === "start" &&
    subject.user === "${user}"
  ) {
    return polkit.Result.YES;
  }
  return polkit.Result.NOT_HANDLED;
});
`;

/**
 * Refuses options that would put something odd into root's files.
 *
 * @param {Omit<SystemInstallOptions, 'sources'>} options - The options
 * @returns {void}
 */
const checkOptions = options => {
  if (!/^[a-z_][\w-]{0,31}$/.test(options.user)) {
    throw invalid(`${options.user} is not a user name`);
  }

  if (!Number.isInteger(options.uid) || options.uid <= 0) {
    throw invalid(`${options.user} must be a user other than root`);
  }

  for (const path of [options.home, options.node, options.nodeLink]) {
    if (!/^\/[\w./+-]+$/.test(path)) {
      throw invalid(`${path} is not a plain absolute path`);
    }
  }
};

/**
 * What an install writes and runs.
 *
 * @param {SystemInstallOptions} options - The options
 * @returns {SystemInstallPlan} The plan
 */
export const planSystemUpdatesInstall = options => {
  checkOptions(options);

  const config = {
    version: HELPER_PROTOCOL,
    user: options.user,
    uid: options.uid,
    request: requestPath(options.home),
    result: SYSTEM_UPDATE_FILES.result,
    node: options.nodeLink,
    keyring: SYSTEM_UPDATE_FILES.keyring,
  };
  const copies = /** @type {(keyof HelperSources)[]} */ (
    Object.keys(SOURCES)
  ).map(key => ({
    path: SYSTEM_UPDATE_FILES[key],
    content: options.sources[key],
    mode: 0o644,
  }));

  return {
    dirs: [
      { path: dirname(SYSTEM_UPDATE_FILES.helper), mode: 0o755, own: true },
      // Shared with the runner manifests: created when missing, kept as is.
      { path: dirname(SYSTEM_UPDATE_FILES.config), mode: 0o755, own: false },
      { path: SYSTEM_UPDATE_FILES.resultDir, mode: 0o755, own: true },
    ],
    files: [
      ...copies,
      {
        path: SYSTEM_UPDATE_FILES.config,
        content: `${JSON.stringify(config, null, 2)}\n`,
        mode: 0o644,
      },
      {
        path: SYSTEM_UPDATE_FILES.unit,
        content: renderSystemUpdateUnit(options.nodeLink),
        mode: 0o644,
      },
      {
        path: SYSTEM_UPDATE_FILES.polkit,
        content: renderSystemUpdatePolkitRule(options.user),
        mode: 0o644,
      },
    ],
    commands: [['systemctl', 'daemon-reload']],
  };
};

/**
 * The helper's source, its modules and the release keys, to copy.
 *
 * @returns {Promise<HelperSources>} Their contents
 */
export const readHelperSources = async () => {
  /** @type {Partial<HelperSources>} */
  const sources = {};

  for (const [key, path] of Object.entries(SOURCES)) {
    const text = await readFile(path, 'utf8');

    sources[/** @type {keyof HelperSources} */ (key)] = text;
  }

  return /** @type {HelperSources} */ (sources);
};

/**
 * @typedef {object} ApplyOptions
 * @property {string} [root] - Where `/` is, for tests
 * @property {(command: string, args: string[], options: { env: NodeJS.ProcessEnv, timeoutMs: number })
 * => Promise<CommandResult>} run - Runs a command
 * @property {NodeJS.ProcessEnv} env - Its environment
 */

/**
 * Runs the commands of a plan, failing on the first that fails.
 *
 * @param {string[][]} commands - The commands
 * @param {ApplyOptions} options - How to run them
 * @returns {Promise<void>}
 */
const runAll = async (commands, options) => {
  for (const [command = '', ...args] of commands) {
    const result = await options.run(command, args, {
      env: options.env,
      timeoutMs: 60_000,
    });

    if (result.code !== 0) {
      throw unavailable(
        `${[command, ...args].join(' ')}: ${commandFailure(result)}`
      );
    }
  }
};

/**
 * Writes an install plan's folders and files as root, then runs its
 * commands. Each file takes the place of the one before in one step, so the
 * rule never stands without the unit.
 *
 * @param {SystemInstallPlan} plan - The plan
 * @param {ApplyOptions} options - Where `/` is and how to run commands
 * @returns {Promise<void>}
 */
export const applySystemUpdatesInstall = async (plan, options) => {
  const root = options.root ?? '/';

  for (const dir of plan.dirs) {
    await mkdir(join(root, dir.path), { recursive: true, mode: dir.mode });

    if (dir.own) {
      await chmod(join(root, dir.path), dir.mode);
    }
  }

  for (const file of plan.files) {
    const path = join(root, file.path);

    await mkdir(dirname(path), { recursive: true, mode: 0o755 });
    await writeFileAtomic(path, file.content, { mode: file.mode });
    await chmod(path, file.mode);
  }

  await runAll(plan.commands, options);
};

/** Every file an install writes, the rule first, and the helper's last result. */
export const SYSTEM_UPDATE_INSTALLED_FILES = Object.freeze([
  SYSTEM_UPDATE_FILES.polkit,
  SYSTEM_UPDATE_FILES.unit,
  SYSTEM_UPDATE_FILES.config,
  SYSTEM_UPDATE_FILES.helper,
  SYSTEM_UPDATE_FILES.helperNode,
  SYSTEM_UPDATE_FILES.helperRequest,
  SYSTEM_UPDATE_FILES.packageRelease,
  SYSTEM_UPDATE_FILES.helperRelease,
  SYSTEM_UPDATE_FILES.provenance,
  SYSTEM_UPDATE_FILES.keyring,
  SYSTEM_UPDATE_FILES.result,
]);

/** What makes polkit forget a rule that is gone. */
export const FORGET_RULE = Object.freeze([
  'systemctl',
  'try-restart',
  'polkit.service',
]);

/**
 * Takes the polkit rule out first. An empty unit file, which masks the unit,
 * holds the name until polkit has forgotten the rule.
 *
 * @param {ApplyOptions} options - Where `/` is and how to run commands
 * @returns {Promise<void>}
 */
const removeRule = async options => {
  const root = options.root ?? '/';
  const rule = join(root, SYSTEM_UPDATE_FILES.polkit);
  const there = await lstatOrNull(rule);

  if (!there) {
    return;
  }

  await writeFileAtomic(join(root, SYSTEM_UPDATE_FILES.unit), '', {
    mode: 0o644,
  });
  await rm(rule, { force: true });
  await runAll([[...FORGET_RULE]], options);
};

/**
 * Takes out everything an install wrote, the last result included. Folders
 * other installs share are kept unless empty.
 *
 * @param {ApplyOptions} options - Where `/` is and how to run commands
 * @returns {Promise<string[]>} The files removed or not there
 */
export const removeSystemUpdates = async options => {
  const root = options.root ?? '/';
  const files = [...SYSTEM_UPDATE_INSTALLED_FILES];

  await removeRule(options);

  for (const file of files) {
    await rm(join(root, file), { force: true });
  }

  for (const dir of [
    SYSTEM_UPDATE_FILES.resultDir,
    dirname(SYSTEM_UPDATE_FILES.helper),
  ]) {
    try {
      await rmdir(join(root, dir));
    } catch {
      // Not there, or holds something else: kept.
    }
  }

  await runAll([['systemctl', 'daemon-reload']], options);

  return files;
};
