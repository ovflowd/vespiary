/**
 * Disk janitor. Rules scale with disk pressure so the disk cannot grow without
 * bound: `normal` below `janitor.diskPressurePct` used (default 75 %; full pass
 * at most every 8 h), `pressure` from there (every run, shorter ages),
 * `critical` from `janitor.diskCriticalPct` (default 90 %; shortest ages,
 * docker prune of everything unused). It never touches data, keys or job
 * results (except the files of a job deleted from the history; files fetched
 * from nodes are copies, kept `janitor.nodeFilesRetentionDays`), nor anything
 * in use: a worktree is removed only when `git status`
 * finds it clean, so dirty trees stay, and a HEAD on no branch or tag (commits
 * nothing else references) is kept too; branches stay in the repository. Under
 * pressure a worktree that stays gives up ignored dependency and build folders
 * (`reclaim.mjs`).
 * Memories nobody uses are archived, which a person can undo.
 */

import { HOUR_MS } from '#core/constants.mjs';
import { minimalEnv, runCommand } from '#core/process.mjs';
import { runGit } from '#executor/git.mjs';
import { expireArchives } from '#git/branches/archive.mjs';

import { keep } from './actions.mjs';
import {
  COMMAND_TIMEOUT_MS,
  DEFAULT_THRESHOLDS,
  FULL_EVERY_HOURS,
  LEVELS,
  LOG_RETENTION_CAP_DAYS,
} from './constants.mjs';
import { pruneDocker } from './docker.mjs';
import { busyPaths, diskUsage } from './files.mjs';
import { cleanJobDirs, cleanLogDir } from './job-files.mjs';
import { byLevel } from './levels.mjs';
import { cleanMemories } from './memories.mjs';
import { cleanNodeFiles } from './node-files.mjs';
import { pruneTables } from './tables.mjs';
import { cleanWorktrees } from './worktrees.mjs';

/** @import { Logger } from 'pino' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { CommandResult, Paths } from '#core/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/**
 * @import {
 *   CommandRunner,
 *   DiskUsage,
 *   JanitorAction,
 *   JanitorDeps,
 *   JanitorPass,
 *   JanitorReport,
 *   LevelIndex,
 *   PrunedRows,
 * } from './types.d.ts'
 */

/** @typedef {Settings['janitor']} JanitorSettings */

/**
 * Starts a program. Git has a starter of its own, and one that could not start
 * is a failed command here, so what it was asked about is kept.
 *
 * @param {string} command - The program
 * @param {string[]} args - Its arguments
 * @param {Parameters<typeof runGit>[1]} options - Where and how it runs
 * @returns {Promise<CommandResult>} The result
 */
const start = async (command, args, options) => {
  if (command !== 'git') {
    return runCommand(command, args, options);
  }
  try {
    const result = await runGit(args, options);
    return result;
  } catch (error) {
    const { message } = /** @type {Error} */ (error);
    return { code: null, stdout: '', stderr: '', error: message };
  }
};

/**
 * A command runner with a minimal, C-locale environment (the janitor parses
 * git's and docker's output). A command that could not run reports why on
 * stderr.
 *
 * @param {string} command - The program
 * @param {Record<string, string>} [env] - Its base environment
 * @returns {CommandRunner} The runner
 */
export const createCommandRunner =
  (command, env) =>
  async (args, options = {}) => {
    const result = await start(command, args, {
      cwd: options.cwd,
      timeoutMs: options.timeoutMs ?? COMMAND_TIMEOUT_MS,
      env: {
        ...(env ?? { ...minimalEnv(process.env), LC_ALL: 'C' }),
        ...options.env,
      },
    });

    return result.code === null
      ? { ...result, stderr: result.stderr || (result.error ?? '') }
      : result;
  };

/**
 * The real system the janitor works on.
 *
 * @returns {JanitorDeps} git, docker, the paths in use and disk usage
 */
export const defaultJanitorDeps = () => ({
  git: createCommandRunner('git'),
  docker: createCommandRunner('docker'),
  busyPaths,
  diskUsage,
});

/**
 * The disk pressure level of a usage.
 *
 * @param {number} usedPct - The share of the disk in use
 * @param {{ diskPressurePct: number, diskCriticalPct: number }} [thresholds]
 * - Where pressure and critical start
 * @returns {LevelIndex} The level's index in `LEVELS`
 */
export const pressureLevel = (usedPct, thresholds = DEFAULT_THRESHOLDS) => {
  if (usedPct >= thresholds.diskCriticalPct) {
    return 2;
  }

  if (usedPct >= thresholds.diskPressurePct) {
    return 1;
  }

  return 0;
};

/**
 * Runs the cleaning steps that delete files.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {{ deps: JanitorDeps, settings: JanitorSettings }} options - The
 * system the janitor works on, and its settings
 * @returns {Promise<void>}
 */
const cleanDisk = async (pass, { deps, settings }) => {
  if (pass.apply) {
    await expireArchives(pass.paths.home, pass.now);
  }
  await cleanWorktrees(pass, deps.git);
  await cleanJobDirs(pass);
  await cleanLogDir(pass);
  await cleanNodeFiles(pass);

  if (settings.docker.enabled) {
    await pruneDocker(pass, {
      docker: deps.docker,
      buildCacheMaxGb: settings.docker.buildCacheMaxGb,
    });
  }
};

/**
 * Runs every cleaning step of a full pass.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {object} options - What else the steps need
 * @param {JanitorDeps} options.deps - The system the janitor works on
 * @param {JanitorSettings} options.settings - The janitor settings
 * @param {boolean} options.leader - Whether this node cleans the shared store
 * @param {boolean} options.held - Whether the files wait for an answer
 * @returns {Promise<PrunedRows | null>} The rows pruned, or null when this node
 * does not prune tables
 */
const runSteps = async (pass, { deps, settings, leader, held }) => {
  if (held) {
    keep(pass, {
      what: 'files',
      path: pass.paths.home,
      bytes: 0,
      note: 'kept: the alert about files that the database does not know waits for an answer',
    });
  } else {
    await cleanDisk(pass, { deps, settings });
  }

  if (!leader) {
    return null;
  }

  await cleanMemories(pass, settings.memoryUnusedDays);

  const pruned = await pruneTables(pass, settings);

  // It needs room for another copy of the search index.
  if (pass.apply && pass.level < 2) {
    await pass.services.jobs.forgetDeleted();
  }

  return pruned;
};

/**
 * Whether a full pass is due: asked for, under pressure, never run, or the last
 * one is old enough.
 *
 * @param
 * {{ full: boolean, level: number, now: number, lastFullAt: number | null }}
 * state - The request and the history
 * @returns {boolean} True when the pass runs its steps
 */
const fullPassDue = ({ full, level, now, lastFullAt }) =>
  full ||
  level > 0 ||
  lastFullAt === null ||
  now - lastFullAt >= FULL_EVERY_HOURS * HOUR_MS;

/**
 * The bytes a pass frees: what it did in apply mode, what it would do in a dry
 * run.
 *
 * @param {JanitorAction[]} actions - The pass's actions
 * @param {boolean} apply - Whether the pass applied them
 * @returns {number} The bytes
 */
const reclaimable = (actions, apply) =>
  actions.reduce(
    (sum, action) => sum + (action.done || !apply ? action.bytes : 0),
    0
  );

/**
 * The state a full pass's steps share, with ages and retention picked for the
 * level.
 *
 * @param {Omit<JanitorPass, 'idleMs' | 'retentionDays' | 'nodeFilesDays' | 'record'>} base - What
 * the pass works on
 * @param {{ settings: JanitorSettings, actions: JanitorAction[] }} report - The
 * settings, and the actions list it fills
 * @returns {JanitorPass} The pass
 */
const createPass = (base, { settings, actions }) => ({
  ...base,
  idleMs: byLevel(settings.worktreeIdleHours, base.level) * HOUR_MS,
  retentionDays: Math.min(
    settings.logRetentionDays,
    byLevel(LOG_RETENTION_CAP_DAYS, base.level)
  ),
  nodeFilesDays: Math.min(
    settings.nodeFilesRetentionDays,
    byLevel(LOG_RETENTION_CAP_DAYS, base.level)
  ),
  /**
   * Adds an action to the report; `done` only counts in apply mode.
   *
   * @param {JanitorAction} action - The action
   * @returns {void}
   */
  record: action => {
    actions.push({ ...action, done: action.done && base.apply });
  },
});

/**
 * The report of a pass.
 *
 * @param {object} pass - What the pass found and did
 * @param {number} pass.now - When it ran
 * @param {string} pass.nodeId - This node
 * @param {boolean} pass.apply - Whether it applied its actions
 * @param {LevelIndex} pass.level - The disk pressure level
 * @param {{ path: string, usedPct: number, freeBytes: number }} pass.disk - The
 * disk's usage
 * @param {boolean} pass.due - Whether the full pass ran
 * @param {number | null} pass.lastFullAt - When the last full pass ran before
 * this one
 * @param {JanitorAction[]} pass.actions - The actions
 * @param {PrunedRows | null} pass.pruned - The table rows pruned
 * @returns {JanitorReport} The report
 */
const buildReport = ({
  now,
  nodeId,
  apply,
  level,
  disk,
  due,
  lastFullAt,
  actions,
  pruned,
}) => ({
  at: now,
  nodeId,
  apply,
  level: LEVELS[level],
  disk: { path: disk.path, usedPct: disk.usedPct, freeBytes: disk.freeBytes },
  ranFull: due,
  lastFullAt: due && apply ? now : lastFullAt,
  actions,
  reclaimableBytes: reclaimable(actions, apply),
  pruned,
  alert:
    level > 0
      ? `disk ${disk.usedPct}% used on ${nodeId}: janitor in ${LEVELS[level]} mode`
      : '',
});

/**
 * One janitor pass over this node's disk.
 *
 * @param {object} options - The pass
 * @param {Services} options.services - The services
 * @param {Paths} options.paths - The Vespiary home's paths
 * @param {string} options.nodeId - This node
 * @param {number} options.now - The current time
 * @param {boolean} options.apply - Delete for real (else a dry run)
 * @param {boolean} [options.full] - Run the full pass even when it is not due
 * @param {boolean} options.leader - Prune shared tables (events, samples,
 * audit) only on the leader
 * @param {boolean} [options.held] - Delete no files (see `cleanupWaits`)
 * @param {boolean} [options.isolated] - Jobs run as a separate agent user
 * @param {number | null} [options.lastFullAt] - When the last full pass ran
 * @param {JanitorDeps} options.deps - The system the janitor works on
 * @param {Logger} [options.log] - The logger
 * @returns {Promise<JanitorReport>} What the pass did or would do
 */
export const runJanitor = async ({
  services,
  paths,
  nodeId,
  now,
  apply,
  full = false,
  leader,
  held = false,
  isolated = false,
  lastFullAt = null,
  deps,
  log,
}) => {
  const settings = await services.settings.get('janitor');
  /** @type {DiskUsage} */
  const disk = await deps.diskUsage(paths.home);
  const level = pressureLevel(disk.usedPct, settings);
  const due = fullPassDue({ full, level, now, lastFullAt });
  /** @type {JanitorAction[]} */
  const actions = [];
  /** @type {PrunedRows | null} */
  let pruned = null;
  if (due) {
    const busy = await deps.busyPaths();
    const pass = createPass(
      { services, paths, now, apply, level, busy, isolated },
      {
        settings,
        actions,
      }
    );
    pruned = await runSteps(pass, { deps, settings, leader, held });
  }

  const report = buildReport({
    now,
    nodeId,
    apply,
    level,
    disk: { path: paths.home, ...disk },
    due,
    lastFullAt,
    actions,
    pruned,
  });
  log?.info(
    {
      apply,
      level: report.level,
      full: due,
      actions: actions.length,
      reclaimableBytes: report.reclaimableBytes,
    },
    'janitor pass finished'
  );

  return report;
};
