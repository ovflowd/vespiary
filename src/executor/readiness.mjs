import { randomUUID } from 'node:crypto';
import { mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { isTokenRefusal, unavailable } from '#core/errors.mjs';
import { GIT_DIR } from '#git/constants.mjs';

import { LAUNCH_FAILURE_LIMIT, READY_BACKOFF_MAX_TICKS } from './constants.mjs';
import { chmodNoFollow } from './files.mjs';
import { requestAgent } from './isolation.mjs';
import { checkJail, waitsForRoom } from './jail-health.mjs';
import { reportManager } from './job-end.mjs';
import { reportBlocked, reportStarts } from './launch-breaker.mjs';
import { reattach } from './reattach.mjs';
import { closeOpenClones } from './repo-guard.mjs';
import { startBlock } from './start-probe.mjs';
import { stateDir } from './state.mjs';
import { userId } from './user-id.mjs';

/** @import { ExecutorRuntime, Isolation } from './types.d.ts' */

/**
 * The agent user's uid: as configured, or looked up by name.
 *
 * @param {Isolation} isolation - How jobs run as the agent user
 * @returns {Promise<{ uid: number | null, problem: string | null }>} The uid,
 * or why the user cannot run jobs
 */
const resolveAgentUid = async isolation => {
  if (isolation.uid !== null || isolation.user === null) {
    return { uid: isolation.uid, problem: null };
  }

  const uid = await userId(isolation.user);
  if (uid === null) {
    return {
      uid,
      problem: `executor.agentUser ${isolation.user} does not exist`,
    };
  }

  if (uid === 0 || uid === process.getuid?.()) {
    return {
      uid: null,
      problem: `executor.agentUser must be an unprivileged user other than the daemon's own (${isolation.user})`,
    };
  }

  return { uid, problem: null };
};

/**
 * Opens Vespiary's home to the agent's group just enough to reach the job
 * directories, and closes again what only the daemon may read, even where a
 * umask of 0007 created it open. The SQLite store is not on the list: it
 * makes its own files owner-only when it opens them, by path, and a
 * descriptor opened and closed here on any of them would drop every lock
 * SQLite holds on it (store/sqlite-files.mjs).
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<void>}
 */
const restrictHome = async runtime => {
  const { paths } = runtime;
  const { config } = runtime.ctx;
  await mkdir(paths.reposDir, { recursive: true, mode: 0o700 });
  await closeOpenClones(paths.reposDir, runtime.log);
  for (const dir of [
    paths.home,
    paths.jobsDir,
    paths.worktreesDir,
    paths.reposDir,
  ]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmodNoFollow(dir, 0o710);
  }

  await mkdir(stateDir(paths), { recursive: true, mode: 0o700 });
  const key = 'file' in config.masterKey ? [config.masterKey.file] : [];
  for (const file of [...key, config.configFile, paths.nodeId]) {
    await chmodNoFollow(file, 0o600);
  }

  await chmodNoFollow(stateDir(paths), 0o700);
  await chmodNoFollow(paths.run, 0o700);
  await chmodNoFollow(join(paths.home, GIT_DIR), 0o700);
};

/**
 * Whether the daemon's umask leaves the group what agents need to write.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<boolean>} True when a directory created 0770 keeps its
 * group bits
 */
const umaskKeepsGroup = async runtime => {
  const probe = join(runtime.paths.jobsDir, `.umask-${randomUUID()}`);
  await mkdir(probe, { mode: 0o770 });
  const info = await stat(probe);
  await rm(probe, { recursive: true, force: true });

  return (info.mode & 0o070) === 0o070;
};

/**
 * Isolated: the reason jobs cannot run as the agent user yet.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<string | null>} The problem, or null when everything checks
 * out (or jobs are not isolated)
 */
const isolationProblem = async runtime => {
  const { isolation, flags } = runtime;
  if (!isolation) {
    return null;
  }

  const agent = await resolveAgentUid(isolation);
  if (agent.problem) {
    return agent.problem;
  }
  const { uid } = agent;

  flags.agentUid = uid;
  let reply;
  try {
    reply = await requestAgent(isolation.socket, { op: 'probe' });
  } catch (error) {
    return /** @type {Error} */ (error).message;
  }

  if (reply.uid !== uid) {
    return `the agent launcher at ${isolation.socket} runs as uid ${reply.uid}, not as the agent user (${uid})`;
  }

  // PID 1 is another user's process on every host, and always in a group.
  const visible = await runtime.jobGroups.groupOf(1);
  if (!visible) {
    return "the daemon can't see the control groups of other users' processes, so it could not tell when a job has ended: mount /proc without hidepid, or with gid= set to a group of the daemon's user, and make /sys/fs/cgroup readable";
  }

  await restrictHome(runtime);
  const keeps = await umaskKeepsGroup(runtime);
  if (!keeps) {
    return "the daemon's umask takes group access away from what agents need to write: run it with UMask=0007";
  }

  return null;
};

/**
 * Gets ready to lease: the agent launcher checks out and the jobs this node
 * held are reattached.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<void>}
 */
const becomeReady = async runtime => {
  const problem = await isolationProblem(runtime);
  if (problem) {
    throw unavailable(problem);
  }

  // The jobs that run here keep their lease, whatever Git does.
  await reattach(runtime);
  if (runtime.isolated || waitsForRoom(runtime)) {
    const broken = await checkJail(runtime);
    if (broken) {
      throw unavailable(broken);
    }
  }

  const blocked = await startBlock(runtime);
  if (blocked) {
    await reportBlocked(runtime, blocked);
    throw unavailable(blocked);
  }

  Object.assign(runtime.flags, {
    ready: true,
    readyFailures: 0,
    notReady: null,
    launchTripped: null,
  });
  runtime.log.info({ isolated: runtime.isolated }, 'executor ready');
  // After failed launches only a job that starts shows that they do.
  if (runtime.flags.launchFailures < LAUNCH_FAILURE_LIMIT) {
    await reportStarts(runtime);
  }
  await reportManager(runtime);
};

/**
 * Why the executor leases nothing, as doctor shows it: what to do about a
 * refused node token, else the error's own text.
 *
 * @param {unknown} error - What the primary, the queue or the launcher threw
 * @returns {string} The reason
 */
export const notReadyReason = error =>
  isTokenRefusal(error)
    ? "the primary refuses this node's token: restart the daemon if `init` ran since it started, else it must join again with a new one (run vespiary nodes add on the primary)"
    : /** @type {Error} */ (error).message;

/**
 * Tries to get ready, backing off (in poll ticks) while the queue, the primary
 * or the agent launcher is away.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<void>}
 */
export const tryReady = async runtime => {
  const { flags } = runtime;
  if (flags.readying) {
    return;
  }

  if (flags.readySkips > 0) {
    flags.readySkips -= 1;

    return;
  }

  flags.readying = true;

  try {
    await becomeReady(runtime);
  } catch (error) {
    flags.readyFailures += 1;
    flags.readySkips =
      Math.min(2 ** flags.readyFailures, READY_BACKOFF_MAX_TICKS) - 1;
    flags.notReady = notReadyReason(error);
    runtime.log.warn(
      { err: error, failures: flags.readyFailures },
      'executor not ready: no jobs are leased until it is'
    );
  } finally {
    flags.readying = false;
  }
};
