/**
 * Whether the Git jail works on this node. While it does not, for example
 * because the disk is full, nothing starts here and nothing that ended is
 * given up: both wait for it.
 */
import { pathExists } from '#core/fs.mjs';
import { inContainer } from '#updates/system.mjs';

import { END_TRIES, JAIL_RETRY_MS } from './constants.mjs';
import { isDiskFull, lowOnDisk } from './failure-kind.mjs';
import { JailError, jailProblem } from './git-jail/index.mjs';
import { sandboxHint } from './sandbox-hint.mjs';

/** @import { Failure } from './save-branch.mjs' */
/** @import { ExecutorRuntime, TrackedJob } from './types.d.ts' */

/**
 * What the last try said on each node in this process, for its heartbeats: the
 * problem, or nothing where Git works. @type {Map<string, string>}
 */
const problems = new Map();

/** When each executor tried last. @type {WeakMap<ExecutorRuntime, number>} */
const tried = new WeakMap();

/** Folders without room for the work of a job that ended, until they have some.
 * @type {WeakMap<ExecutorRuntime, Set<string>>} */
const full = new WeakMap();

/** What a node says where a job found no room. */
const NO_ROOM = 'Jobs find no room for their work: no space left on device';

/** Checks that are going on. @type {WeakMap<ExecutorRuntime, Promise<string | null>>} */
const checks = new WeakMap();

/** The end of a job that waits for the jail, as decided where it failed. */
export class JailDown extends Error {}

/**
 * Why no job starts on a node of this process.
 *
 * @param {string} nodeId - The node
 * @returns {string | undefined} The problem, an empty text where Git works,
 * or undefined while nobody has tried yet
 */
export const sandboxProblemOf = nodeId => problems.get(nodeId);

/**
 * Tells the owner once when the jail stops working and once when it works again.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {string | null} problem - Why it does not work
 * @param {string} [before] - What the last try said
 * @returns {Promise<void>}
 */
const report = async ({ ctx, flags, log }, problem, before) => {
  const known = flags.jailBroken !== null;
  const same = flags.jailBroken === Boolean(problem);
  flags.jailBroken = Boolean(problem);
  if (same || !(problem || known)) {
    return;
  }

  const node = ctx.config.cluster.nodeName;
  const works = before?.startsWith(NO_ROOM)
    ? `Jobs find room for their work again on ${node}`
    : `Git runs in its sandbox again on ${node}`;
  try {
    await ctx.services.eventsLog.append('alert', {
      subject: { kind: 'node', id: ctx.nodeId },
      data: {
        level: problem ? 'error' : 'info',
        kind: problem ? 'executor.git_sandbox' : 'executor.git_sandbox_works',
        text: problem ? `No jobs start on ${node}. ${problem}` : works,
      },
    });
  } catch (error) {
    log.warn({ err: error }, 'could not raise an alert');
  }
};

/**
 * What an owner can do about a jail that does not work.
 *
 * @param {string} problem - Why it does not work
 * @returns {Promise<string>} The hint
 */
const hintFor = async problem => {
  if (isDiskFull({ message: problem })) {
    return 'free space on its disk';
  }
  const container = await inContainer({
    env: process.env,
    exists: pathExists,
  });

  return sandboxHint(problem, container) ?? 'install bubblewrap, or update it';
};

/**
 * Whether a job that ended waits for room on a disk. A node starts no jobs
 * meanwhile: they would find none either.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {boolean} True until there is room
 */
export const waitsForRoom = runtime => full.has(runtime);

/**
 * Remembers folders that had no room. While they have next to none, the node
 * waits as for a broken jail.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {string[]} folders - Where something found no room
 */
const needRoom = (runtime, folders) => {
  full.set(runtime, new Set([...(full.get(runtime) ?? []), ...folders]));
};

/**
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<boolean>} Whether a disk still has next to no room
 */
const stillFull = async runtime => {
  const low = await lowOnDisk([...(full.get(runtime) ?? [])]);
  if (!low) {
    full.delete(runtime);
  }
  return low;
};

/**
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<string | null>} The problem, with what helps, or null
 */
const tryJail = async runtime => {
  const { nodeId } = runtime.ctx;
  let problem;
  try {
    problem = await jailProblem(runtime.paths);
  } catch (error) {
    // The try needs a folder, which a full disk has no room for.
    problem = `Git cannot run in its sandbox: ${/** @type {Error} */ (error).message}`;
  }
  const low = await stillFull(runtime);
  if (!problem && low) {
    problem = NO_ROOM;
  }
  if (problem) {
    const hint = await hintFor(problem);
    problem = `${problem}; ${hint}`;
  }
  const before = problems.get(nodeId);
  problems.set(nodeId, problem ?? '');
  tried.set(runtime, runtime.ctx.clock.now());
  await report(runtime, problem, before);
  return problem;
};

/**
 * Tries the Git jail. Jobs wait until it works.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<string | null>} The problem, with what helps, or null
 */
export const checkJail = async runtime => {
  const running = checks.get(runtime);
  if (running) {
    return running;
  }
  const check = tryJail(runtime);
  checks.set(runtime, check);
  try {
    const problem = await check;
    return problem;
  } finally {
    checks.delete(runtime);
  }
};

/**
 * Tries the jail and stops leasing where it does not work. The executor gets
 * ready again by itself.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<boolean>} Whether Git runs in it
 */
const recheck = async runtime => {
  const problem = await checkJail(runtime);
  if (problem) {
    Object.assign(runtime.flags, { ready: false, notReady: problem });
  }
  return !problem;
};

/**
 * Whether a job can be finished now. If not, it stays as it is with its lease,
 * and the monitor asks again. A jail that did not work is tried again here once
 * in a while, so that a job waits for Git alone and not for all that a node
 * needs to start jobs.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<boolean>} True where Git works, or needs no jail
 */
export const canFinish = async runtime => {
  if (!runtime.isolated && !waitsForRoom(runtime)) {
    return true;
  }
  const since = runtime.ctx.clock.now() - (tried.get(runtime) ?? -Infinity);
  if (runtime.flags.jailBroken && since < JAIL_RETRY_MS) {
    return false;
  }
  const works = await recheck(runtime);
  return works;
};

/**
 * @param {unknown} error - A failure
 * @returns {boolean} Whether the jail or a full disk is behind it
 */
const fromJail = error => error instanceof JailError || isDiskFull(error);

/**
 * Whether work on a job failed because the jail stopped working, and not for a
 * reason of its own. A full disk counts only while the jail does not work
 * either, or there is still next to no room.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {unknown} error - The failure
 * @returns {Promise<boolean>} True when the job can only wait
 */
export const jailBroke = async (runtime, error) => {
  if (!fromJail(error)) {
    return false;
  }
  if (isDiskFull(error)) {
    needRoom(runtime, [runtime.paths.home]);
  }
  const works = await recheck(runtime);
  return !works;
};

/**
 * Whether the end of a job is put off after the jail or a full disk failed it.
 * While the jail does not work, it is. So it is while a disk that was full has
 * next to no room: the jail starts on one that has room for a folder and none
 * for a file. The node then waits as for a broken jail, instead of trying the
 * whole end every second. Otherwise the reason may be gone, so the end is tried a few more
 * times before the job fails.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {boolean} noRoom - Whether a full disk failed it
 * @returns {Promise<boolean>} True when the job stays as it is
 */
const putsOff = async (runtime, item, noRoom) => {
  if (noRoom) {
    const { root } = item.state.workspace ?? {};
    needRoom(runtime, [runtime.paths.home, ...(root ? [root] : [])]);
  }
  const works = await recheck(runtime);
  if (!works) {
    return true;
  }
  item.endTries = (item.endTries ?? 0) + 1;
  item.nextEndAt = runtime.ctx.clock.now() + JAIL_RETRY_MS;
  return item.endTries <= END_TRIES;
};

/**
 * Whether a job whose end failed stays as it is, to be finished later. What
 * {@link JailDown} says was decided where it failed, and is not asked again:
 * a jail that works by now would give the finished job up.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {unknown} error - The failure
 * @returns {Promise<boolean>} True when the job can only wait
 */
export const endWaits = async (runtime, item, error) => {
  if (error instanceof JailDown) {
    return true;
  }
  if (!fromJail(error)) {
    return false;
  }
  const waits = await putsOff(runtime, item, isDiskFull(error));
  return waits;
};

/**
 * Keeps a job from failing for good because its branch could not be saved
 * while the jail did not work or the disk was full.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {Failure} failure - Why its branch has no commit
 * @returns {Promise<void>}
 * @throws {JailDown} When the job waits instead
 */
export const holdUnsaved = async (runtime, item, { kind, error }) => {
  if (kind !== 'disk' && kind !== 'sandbox') {
    return;
  }
  const waits = await putsOff(runtime, item, kind === 'disk');
  if (waits) {
    throw new JailDown(error);
  }
};
