import { realpath, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

import { forbidden, invalid, unavailable } from '#core/errors.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { commandFailure, minimalEnv, runCommand } from '#core/process.mjs';
import { runnerHostChecks } from '#runners/doctor.mjs';
import { SYSTEM_UPDATE_FILES } from '#updates/constants.mjs';
import { checkRootChain, linkSteps } from '#updates/system-helper-node.mjs';
import {
  applySystemUpdatesInstall,
  FORGET_RULE,
  planSystemUpdatesInstall,
  readHelperSources,
  removeSystemUpdates,
  SYSTEM_UPDATE_INSTALLED_FILES,
} from '#updates/system-install.mjs';

import { examples } from '../arguments.mjs';
import { bind } from '../context.mjs';
import { stableNodePath } from '../system.mjs';

/** @import { Command } from 'commander' */
/** @import { CommandContext, Io } from '../types.d.ts' */

/**
 * Refuses a binary root would run that someone else could replace: it and
 * every folder above it must be root's and writable by no one else.
 *
 * @param {string} path - The binary, links resolved
 * @returns {Promise<void>}
 */
export const assertRootOwned = async path => {
  let current = path;

  for (;;) {
    const info = await stat(current);

    if (info.uid !== 0 || (info.mode & 0o022) !== 0) {
      throw invalid(
        `${current} is not root's alone, so root must not run ${path}: install Node.js system-wide, or pass --node with one that is`
      );
    }

    const parent = dirname(current);

    if (parent === current) {
      return;
    }

    current = parent;
  }
};

/**
 * Refuses a link root would run through and a Node.js update would switch
 * that someone else could repoint: every link on the way, and the folders
 * each is in, must be root's and writable by no one else.
 *
 * @param {string} path - The binary, links unresolved
 * @returns {Promise<void>}
 */
export const assertRootLinks = async path => {
  const steps = await linkSteps(path);

  for (const step of steps) {
    try {
      await checkRootChain(step.path, { owner: 0, top: '/' });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);

      throw invalid(
        `${reason}, so root must not run ${path}: install Node.js system-wide, or pass --node with one that is`
      );
    }
  }
};

/**
 * The id of a user.
 *
 * @param {string} user - The user
 * @param {NodeJS.ProcessEnv} env - The environment
 * @returns {Promise<number>} The id
 */
const userId = async (user, env) => {
  const result = await runCommand('id', ['-u', '--', user], {
    env,
    timeoutMs: 10_000,
  });

  if (result.code !== 0) {
    throw invalid(`no user ${user}: ${commandFailure(result)}`);
  }

  return Number(result.stdout.trim());
};

/**
 * Refuses a host the helper cannot work on: not apt, a container, or a
 * polkit that ignores JavaScript rules.
 *
 * @returns {Promise<void>}
 */
const assertHost = async () => {
  const apt = await pathExists('/usr/bin/apt-get');
  const dpkg = await pathExists('/usr/bin/dpkg-query');

  if (!apt || !dpkg) {
    throw unavailable(
      'system updates through Vespiary need apt (Debian or Ubuntu); elsewhere, run the commands the Updates page shows'
    );
  }

  const docker = await pathExists('/.dockerenv');
  const podman = await pathExists('/run/.containerenv');

  if (docker || podman) {
    throw unavailable('in a container, the image brings system packages');
  }

  const host = await runnerHostChecks();
  const polkit = host.find(item => item.name === 'polkit');

  if (!polkit?.ok) {
    throw unavailable(
      'polkit 0.106 or later (polkitd) must be installed: the rule that lets the daemon start the helper is JavaScript'
    );
  }
};

/**
 * The daemon's data folder with its links resolved, as root's helper must
 * reach it: a link anywhere on the way would make it refuse every request.
 * The folder must exist and belong to the daemon's user.
 *
 * @param {string} home - The data folder as given
 * @param {{ user: string, uid: number }} owner - The daemon's user and id
 * @returns {Promise<string>} The folder, links resolved
 */
export const resolveHome = async (home, owner) => {
  let real;

  try {
    real = await realpath(home);
  } catch {
    throw invalid(
      `${home} does not exist: start the daemon once, or pass --vespiary-home with its data directory`
    );
  }

  const info = await stat(real);

  if (!info.isDirectory() || info.uid !== owner.uid) {
    throw invalid(`${real} is not a directory ${owner.user} owns`);
  }

  return real;
};

/**
 * The Node.js binary the helper runs on, and the same binary as found,
 * links unresolved, which the unit runs and a Node.js update switches:
 * `--node` when it is a link, else the first `node` on PATH that is a link to
 * the same binary, else the binary itself.
 *
 * @param {string | undefined} given - `--node`
 * @param {NodeJS.ProcessEnv} env - The environment
 * @returns {Promise<{ node: string, nodeLink: string }>} The binary, links
 * resolved, and as found
 */
export const findNode = async (given, env) => {
  const node = await realpath(given ?? process.execPath);

  if (given && given !== node) {
    return { node, nodeLink: given };
  }

  const nodeLink = await stableNodePath(env, node);

  return { node, nodeLink };
};

/**
 * Takes the helper, its unit and polkit rule out, or with `--print` only
 * lists what that removes.
 *
 * @param {CommandContext} ctx - The command context
 * @param {NodeJS.ProcessEnv} env - The commands' environment
 * @returns {Promise<void>}
 */
const removeHelper = async ({ opts, out }, env) => {
  if (opts.print) {
    out.result({ remove: SYSTEM_UPDATE_INSTALLED_FILES }, data => {
      const [rule, ...others] = data.remove;

      out.line(`empty ${SYSTEM_UPDATE_FILES.unit}, which masks it`);
      out.line(`remove ${rule}`);
      out.line(FORGET_RULE.join(' '));

      for (const file of others) {
        out.line(`remove ${file}`);
      }

      out.line('systemctl daemon-reload');
    });

    return;
  }

  const files = await removeSystemUpdates({ run: runCommand, env });

  out.result({ removed: files }, () =>
    out.success('removed the system update helper, its unit and rule')
  );
};

/**
 * Installs the root helper, its unit and polkit rule, or takes them out;
 * `--print` only shows what either would do.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const installSystemUpdates = async ctx => {
  const { opts, out } = ctx;
  const env = minimalEnv(ctx.io.env);
  const isRoot = process.getuid?.() === 0;

  if (!opts.print && !isRoot) {
    throw forbidden(
      'the helper and its polkit rule are root files: run it with sudo, or pass --print to see them'
    );
  }

  if (opts.remove) {
    await removeHelper(ctx, env);

    return;
  }

  const { node, nodeLink } = await findNode(opts.node, env);
  const uid = await userId(opts.user, env);
  const home = await resolveHome(opts.vespiaryHome, { user: opts.user, uid });
  const sources = await readHelperSources();
  const plan = planSystemUpdatesInstall({
    user: opts.user,
    uid,
    home,
    node,
    nodeLink,
    sources,
  });

  if (opts.print) {
    out.result(plan, data => {
      for (const file of data.files) {
        out.line(`write ${file.path} (mode ${file.mode.toString(8)})`);
      }

      for (const command of data.commands) {
        out.line(command.join(' '));
      }
    });

    return;
  }

  await assertHost();
  await assertRootOwned(node);
  await assertRootLinks(nodeLink);
  await applySystemUpdatesInstall(plan, { run: runCommand, env });
  out.result({ files: plan.files.map(file => file.path) }, () => {
    out.success(`${opts.user} may now start the system update helper`);
    out.line(
      '  next: vespiary updates check, then Apply on the Updates page (each run needs an approval)'
    );
  });
};

/**
 * Registers `vespiary install system-updates`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} install - The `install` command
 * @returns {void}
 */
export const registerInstallSystemUpdates = (io, install) => {
  const command = install
    .command('system-updates')
    .option('--user <name>', "the daemon's user (default vespiary)", 'vespiary')
    .option(
      '--vespiary-home <dir>',
      "the daemon's data directory (default /var/lib/vespiary)",
      '/var/lib/vespiary'
    )
    .option(
      '--node <path>',
      'the Node.js binary root runs the helper with (default: this one; must be root-owned)'
    )
    .option('--remove', 'take the helper, its unit and its polkit rule out')
    .option('--print', 'only print what an install writes')
    .option('--json', 'print JSON')
    .description(
      'let the daemon upgrade its own system packages with apt, and a Node.js from nodejs.org, each run approved (root; docs/updates.md)'
    );

  examples(command, [
    'sudo vespiary install system-updates',
    'sudo vespiary install system-updates --user alex --vespiary-home /home/alex/.vespiary',
    'sudo vespiary install system-updates --remove',
  ]);
  bind(io, command, installSystemUpdates);
};
