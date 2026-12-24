import { readFile } from 'node:fs/promises';

import { conflict } from '#core/errors.mjs';
import { socketAnswers } from '#core/net.mjs';
import { currentUserName } from '#core/process.mjs';
import { truncate } from '#core/text.mjs';
import { stripHomeWrites } from '#executor/home-writes.mjs';
import { installedGitProblem } from '#git/version.mjs';
import { wipeLeftoverEnvFiles } from '#orchestrator/tmux/launch.mjs';
import { deployedProblems, RECOVERY } from '#security/deployed-hooks.mjs';
import { runsAgents } from '#services/nodes.mjs';

/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { HomeWrites } from '#executor/home-writes.mjs' */
/** @import { ModuleContext } from './types.d.ts' */

/** How many paths a message names. */
const NAMED_MAX = 10;

/**
 * The pid in a pidfile.
 *
 * @param {string} pidfile - The pidfile path
 * @returns {Promise<string>} Its trimmed content, empty when unreadable
 */
const readPid = async pidfile => {
  try {
    const content = await readFile(pidfile, 'utf8');

    return content.trim();
  } catch {
    return '';
  }
};

/**
 * Refuses a second daemon on the same home before it touches the store: the
 * first one answers on the socket.
 *
 * @param {BootstrapConfig} config - The bootstrap configuration
 * @param {string} pidfile - The pidfile path
 * @returns {Promise<void>}
 */
export const assertNotRunning = async (config, pidfile) => {
  const running = await socketAnswers(config.socket);

  if (!running) {
    return;
  }

  const pid = await readPid(pidfile);
  const which = pid ? ` (pid ${pid})` : '';

  throw conflict(
    `a Vespiary daemon is already running for ${config.home}${which}`
  );
};

/**
 * Logs a problem found at start and raises an alert about this node, which
 * ends when the next start no longer finds it.
 *
 * @param {ModuleContext} ctx - Daemon services
 * @param {string} kind - The alert's kind
 * @param {string} text - What is wrong and what to do
 */
const report = async ({ services, log, nodeId }, kind, text) => {
  log.error(text);
  await services.eventsLog.append('alert', {
    subject: { kind: 'node', id: nodeId },
    data: { level: 'error', kind, text },
  });
};

/**
 * @param {string[]} paths - Entries of a home
 * @returns {string} The names of the first ones
 */
const named = paths =>
  paths
    .slice(0, NAMED_MAX)
    .map(path => truncate(path, 200))
    .concat(
      paths.length > NAMED_MAX ? [`${paths.length - NAMED_MAX} more`] : []
    )
    .join(', ');

/**
 * What the owner has to do about files that the daemon cannot change. A job
 * can have made and named them, so no sentence is a command with their path.
 *
 * @param {HomeWrites} writes - What was found in the homes
 * @returns {string[]} The sentences, none when nothing is left to do
 */
export const homeProblems = ({ foreign, failed, toJobs }) => {
  const user = currentUserName() ?? String(process.getuid?.());
  const problems = [];
  if (toJobs.length > 0) {
    problems.push(
      `Programs that Vespiary finds by name lead to folders where jobs write: ${named(toJobs)}. Delete these links, and install the programs again.`
    );
  }
  if (foreign.length > 0) {
    problems.push(
      `Among the programs and settings of ${user}, these belong to another user, who can change them: ${named(foreign)}. Look at each one with ls -ld. While no job runs, the owner of this server must give each one that is theirs to ${user}, and remove each one that nobody knows, as root.`
    );
  }
  if (failed.length > 0) {
    problems.push(
      `Vespiary could not take write access for other users from these: ${named(failed)}. While no job runs, ${user} must take that write access from each one.`
    );
  }

  return problems;
};

/**
 * Takes write access for others from the programs and settings of the daemon's
 * user, before the daemon runs one of them. Logs what was open, and raises an
 * alert for what the owner has to do.
 *
 * @param {ModuleContext} ctx - Daemon services
 * @returns {Promise<void>} When it is done, or the start need not wait longer
 */
export const checkHome = ctx =>
  stripHomeWrites(ctx, async writes => {
    const problems = homeProblems(writes);
    if (problems.length > 0) {
      await report(
        ctx,
        'home',
        [...problems, 'Then restart Vespiary.'].join(' ')
      );
    }
  });

/**
 * Finds a Git that is too old. A satellite that only shares files or hosts
 * runners needs none.
 *
 * @param {ModuleContext} ctx - Daemon services
 */
const checkGit = async ctx => {
  const { config, nodeId, services } = ctx;
  const node = await services.nodes.get(nodeId);
  if (config.cluster.mode === 'satellite' && !runsAgents(node)) {
    return;
  }
  const problem = await installedGitProblem(ctx.env ?? process.env);
  if (problem) {
    await report(
      ctx,
      'git_version',
      `${problem} Update Git, then restart Vespiary on this node.`
    );
  }
};

/**
 * Removes environment files that a start before this daemon's left behind.
 *
 * @param {ModuleContext} ctx - Daemon services
 */
const removeLeftovers = async ({ paths, log }) => {
  const startedAt = Date.now() - process.uptime() * 1000;
  const { removed, failed } = await wipeLeftoverEnvFiles(paths.run, startedAt);
  if (removed > 0) {
    log.info({ removed }, 'removed environment files a failed start left');
  }
  if (failed.length > 0) {
    log.warn(
      { folder: paths.run, failed: named(failed) },
      'could not remove environment files with credentials that a failed start left, delete them by hand'
    );
  }
};

/**
 * Finds hooks that need repair, and a master key that does not open every
 * stored secret, as after restoring only the database: credentials entered
 * meanwhile are lost once the original key is back.
 *
 * @param {ModuleContext} ctx - Daemon services
 */
export const checkStart = async ctx => {
  const { paths, config, services } = ctx;
  await removeLeftovers(ctx);
  const problems = await deployedProblems(
    paths.home,
    null,
    config.executor.agentUser
  );
  for (const problem of problems) {
    await report(ctx, 'hooks', [problem, RECOVERY].join(' '));
  }
  await checkGit(ctx);

  const opens = await services.secrets.opens();
  if (!opens) {
    const { masterKey } = config;
    const place = 'file' in masterKey ? masterKey.file : masterKey.env;
    await report(
      ctx,
      'master_key',
      `This master key does not open every stored secret. Put the original key back at ${place} and restart. If it is lost or already there, enter the credentials that stopped working again.`
    );
  }
};
