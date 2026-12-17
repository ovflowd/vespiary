import { readTextFile } from '#core/fs.mjs';
import { newShortCode } from '#core/ids.mjs';

import { ciUnit } from '../manifest.mjs';
import {
  BASE_LABELS,
  DRAIN_GRACE_MS,
  EXIT,
  FAST_EXIT_MS,
  OFFLINE_ALERT_MS,
} from './constants.mjs';
import { jobFromEvent } from './jobs.mjs';
import { backoff } from './pass.mjs';
import { mintJit, registrationToken } from './registrar.mjs';
import { renderCiEnv } from './units.mjs';

/** @import { RunnerSlot, UnitState } from '../types.d.ts' */
/** @import { GithubPass } from './pass.mjs' */
/**
 * @import {
 *   GithubOptions,
 *   GithubScope,
 *   GithubSlotStatus,
 *   HookEvent,
 *   SlotJob,
 * } from './types.d.ts'
 */

/** Exit codes after which a newer runner should be in the cache. */
const REFRESH_EXITS = new Set(
  /** @type {number[]} */ ([
    EXIT.updating,
    EXIT.runOnceUpdating,
    EXIT.configurationRefreshed,
    EXIT.versionDeprecated,
  ])
);

/**
 * A node name as it may appear in a runner name or label.
 *
 * @param {string} name - The node's name
 * @returns {string} The tag
 */
export const nodeTag = name =>
  name
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
    .slice(0, 20) || 'node';

/**
 * The labels of a pool's runners: the base ones, the architecture, the node
 * and the pool's own.
 *
 * @param {GithubOptions} options - The pool's options
 * @param {{ arch: string, node: string }} host - The architecture and node
 * @returns {string[]} The labels
 */
export const runnerLabels = (options, host) => [
  ...new Set([
    ...BASE_LABELS,
    host.arch === 'x64' ? 'X64' : 'ARM64',
    `vespiary-node-${nodeTag(host.node)}`,
    ...options.labels,
  ]),
];

/**
 * Reads what the last cleanup of a slot recorded.
 *
 * @param {string} path - The state file root writes
 * @returns {Promise<{ ok: boolean, at: number, detail: string } | null>} The
 * outcome, or null when none was recorded
 */
const readCleanup = async path => {
  const text = await readTextFile(path, { maxBytes: 512 });
  const match = /^(ok|failed) (\d+) ?([\w -]*)$/.exec(text?.trim() ?? '');

  if (!match) {
    return null;
  }

  return {
    ok: match[1] === 'ok',
    at: Number(match[2]) * 1000,
    detail: (match[3] ?? '').trim(),
  };
};

/**
 * Applies hook events to a slot's job; returns the jobs they finished.
 *
 * @param {GithubSlotStatus} next - The slot's status, changed in place
 * @param {HookEvent[]} events - The events
 * @param {{ scope: GithubScope, now: number }} context - The scope and time
 * @returns {SlotJob[]} The jobs that completed
 */
export const applyEvents = (next, events, { scope, now }) => {
  /** @type {SlotJob[]} */
  const finished = [];

  for (const event of events) {
    if (event.phase === 'started') {
      next.job = jobFromEvent(event, scope, now);
    } else if (next.job?.result === 'running') {
      const ended = Math.min(event.at || now, now);

      finished.push({
        ...next.job,
        endedAt: Math.max(ended, next.job.startedAt),
        result: 'completed',
      });
      next.job = null;
    }
  }

  return finished;
};

/**
 * Marks a slot's running job as ended by Vespiary.
 *
 * @param {GithubSlotStatus} next - The slot
 * @param {string} why - `timeout` or `stop`
 * @returns {void}
 */
const cancelJob = (next, why) => {
  if (next.job?.result === 'running') {
    next.job = { ...next.job, cancelledBy: why };
  }
};

/**
 * Takes a slot out of service when its cleanup failed or never reported.
 * It does not come back by itself: an admin runs `runners restart`.
 *
 * @param {GithubPass} pass - The pass
 * @param {number} n - The slot
 * @param {GithubSlotStatus} next - Its status, changed in place
 * @returns {Promise<void>}
 */
const checkCleanup = async (pass, n, next) => {
  const cleanup = await readCleanup(pass.layout.ciState(n));
  const startedAt = Number(next.startedAt);

  if (cleanup === null || cleanup.at < startedAt - 1000) {
    next.outOfService = 'the cleanup after the job did not report back';
  } else if (!cleanup.ok) {
    next.outOfService = `cleanup failed (${cleanup.detail || 'unknown'})`;
  }
};

/**
 * Backs a slot off after a runner error or a fast exit, whatever the code,
 * so a broken network or broker cannot turn into a mint loop.
 *
 * @param {GithubPass} pass - The pass
 * @param {GithubSlotStatus} next - Its status, changed in place
 * @param {number | null} code - The runner's exit code
 * @returns {void}
 */
const exitBackoff = (pass, next, code) => {
  const fast = pass.now - Number(next.startedAt) < FAST_EXIT_MS;
  const failed = code !== null && code !== EXIT.success;

  next.fastExits = fast || failed ? (next.fastExits ?? 0) + 1 : 0;
  next.backoffUntil =
    next.fastExits > 0 ? pass.now + backoff(next.fastExits) : null;

  if (code !== null && REFRESH_EXITS.has(code)) {
    pass.memo.release = { at: 0, version: null, deprecatesAt: null };
  }

  if (code === EXIT.sessionConflict) {
    pass.lastError =
      'GitHub says another runner holds this registration session';
    pass.problems.add('register');
  }
};

/**
 * Handles a slot whose runner exited: records its job, checks its cleanup,
 * backs off after errors, and deletes a registration left behind.
 *
 * @param {GithubPass} pass - The pass
 * @param {number} n - The slot
 * @param {GithubSlotStatus} next - Its status, changed in place
 * @param {UnitState} unit - Its unit
 * @returns {Promise<void>}
 */
export const settleExit = async (pass, n, next, unit) => {
  const code = typeof unit.exitStatus === 'number' ? unit.exitStatus : null;

  await checkCleanup(pass, n, next);

  if (next.job?.result === 'running') {
    pass.finished.push({
      ...next.job,
      endedAt: pass.now,
      result: next.job.cancelledBy ? 'cancelled' : 'ended',
      slot: n,
      runner: next.runnerName ?? null,
    });
  }

  exitBackoff(pass, next, code);

  if (next.registrationId) {
    await pass.deregister(next.registrationId);
  }

  Object.assign(next, {
    exitCode: code,
    startedAt: null,
    runnerName: null,
    registrationId: null,
    deregisteredAt: null,
    job: null,
    memoryBytes: null,
    github: null,
    idleSince: null,
    workerSince: null,
  });
};

/**
 * Whether the runner list was read after a slot's runner started, so a name
 * missing from it is really gone.
 *
 * @param {GithubPass} pass - The pass
 * @param {GithubSlotStatus} next - The slot
 * @returns {boolean} True when it was
 */
const listedSince = (pass, next) =>
  (pass.memo.list?.at ?? 0) > Number(next.startedAt ?? 0);

/**
 * Drains a running slot without cancelling a job: SIGTERM cancels one, so a
 * runner is stopped only once its registration is gone (it cannot get a
 * job any more) and it shows none for a grace period.
 *
 * @param {GithubPass} pass - The pass
 * @param {number} n - The slot
 * @param {GithubSlotStatus} next - Its status, changed in place
 * @param {boolean} running - Whether it may hold a job
 * @returns {Promise<void>}
 */
const drainSlot = async (pass, n, next, running) => {
  if (running) {
    next.state = 'busy';

    return;
  }

  if (
    !next.deregisteredAt &&
    !next.registrationId &&
    !listedSince(pass, next)
  ) {
    // A persistent runner's id comes from the runner list: it is never
    // stopped before a list read after its start says it is gone.
    if (pass.memo.list) {
      pass.memo.list.at = 0;
    }

    next.state = 'draining';

    return;
  }

  if (!next.deregisteredAt) {
    let result = /** @type {string | undefined} */ ('gone');

    if (next.registrationId) {
      result = await pass.deregister(next.registrationId);
    }

    if (result === 'deleted' || result === 'gone') {
      next.deregisteredAt = pass.now;
    }

    next.state = result === 'busy' ? 'busy' : 'draining';

    return;
  }

  if (pass.now - next.deregisteredAt < DRAIN_GRACE_MS) {
    next.state = 'draining';

    return;
  }

  await pass.deps.driver.stop(ciUnit(n));
  next.state = 'stopping';
};

/**
 * Stops a running slot now: its registration goes first, and a job it runs
 * is recorded as stopped by Vespiary. The API asked for confirmation.
 *
 * @param {GithubPass} pass - The pass
 * @param {number} n - The slot
 * @param {GithubSlotStatus} next - Its status, changed in place
 * @param {string} why - `stop` or `timeout`
 * @returns {Promise<void>}
 */
const stopSlot = async (pass, n, next, why) => {
  if (next.registrationId && why === 'stop') {
    await pass.deregister(next.registrationId);
  }

  cancelJob(next, why);
  await pass.deps.driver.stop(ciUnit(n));
  next.state = 'stopping';
};

/**
 * One slot whose runner runs: stopping or draining it toward the desired
 * state, ending a job past its timeout, or reporting it idle or busy.
 *
 * @param {GithubPass} pass - The pass
 * @param {{ slot: RunnerSlot, next: GithubSlotStatus, effective: string,
 * usable: boolean }} target - The slot, its status, its effective desired
 * state and whether it is within the pool's count
 * @returns {Promise<void>}
 */
export const superviseAlive = async (pass, target) => {
  const { slot, next, effective, usable } = target;
  const worker = await pass.deps.host.workerAlive(slot.n);
  const running =
    next.job?.result === 'running' || next.github?.busy === true || worker;

  next.workerSince = worker ? (next.workerSince ?? pass.now) : null;

  next.memoryBytes = await pass.deps.host.memoryOf(slot.n);

  if (next.activeState === 'deactivating') {
    // Already stopping: its cleanup runs, nothing to ask GitHub again.
    next.state = 'stopping';

    return;
  }

  if (effective === 'stopped') {
    await stopSlot(pass, slot.n, next, 'stop');

    return;
  }

  if (effective === 'drained' || !usable || pass.blocked) {
    await drainSlot(pass, slot.n, next, running);

    return;
  }

  if (timedOut(pass, next)) {
    await stopSlot(pass, slot.n, next, 'timeout');

    return;
  }

  markServing(pass, next, running);
};

/**
 * Whether a slot's job ran past the pool's job timeout. The clock starts
 * when the daemon first saw `Runner.Worker`, or at the job's `started`
 * hook, never before the unit's start: the job writes the hooks, so a forged
 * `completed` cannot stop the clock while a worker runs.
 *
 * @param {GithubPass} pass - The pass
 * @param {GithubSlotStatus} next - The slot
 * @returns {boolean} True when it did
 */
const timedOut = (pass, next) => {
  const job = next.job?.result === 'running' ? next.job : null;
  const starts = [
    next.workerSince ?? null,
    job ? Math.max(job.startedAt, Number(next.startedAt ?? 0)) : null,
  ].filter(value => value !== null);

  if (starts.length === 0) {
    return false;
  }

  return pass.now - Math.min(...starts) > pass.options.jobTimeoutMin * 60_000;
};

/**
 * Reports a serving slot as busy, idle (online on GitHub) or registering,
 * and notes an idle runner GitHub has shown offline for too long.
 *
 * @param {GithubPass} pass - The pass
 * @param {GithubSlotStatus} next - The slot, changed in place
 * @param {boolean} running - Whether it runs a job
 * @returns {void}
 */
const markServing = (pass, next, running) => {
  if (running) {
    next.state = 'busy';
    next.idleSince = null;

    return;
  }

  const status = next.github?.status;

  next.idleSince = next.idleSince ?? pass.now;
  next.state = status === 'online' ? 'idle' : 'registering';

  if (status === 'offline' && pass.now - next.idleSince > OFFLINE_ALERT_MS) {
    pass.problems.add('offline');
  }
};

/**
 * The environment file of a slot's next start: a JIT config, or a
 * persistent runner's registration inputs.
 *
 * @param {GithubPass} pass - The pass
 * @param {{ name: string, labels: string[], groupId: number }} runner - Its
 * name, labels and group
 * @returns {Promise<{ env: string, id: number | null } | null>} The file and
 * the registration id, or null when GitHub refused
 */
const registration = async (pass, runner) => {
  const { options, scope } = pass;

  if (options.persistent) {
    const token = await pass.api(client => registrationToken(client, scope));

    if (!token) {
      return null;
    }

    const path =
      scope.kind === 'org' ? scope.owner : `${scope.owner}/${scope.repo}`;
    const env = renderCiEnv({
      persistent: {
        url: `https://github.com/${path}`,
        token,
        name: runner.name,
        labels: runner.labels,
        group: options.group,
        workFolder: options.workFolder,
      },
    });

    return { env, id: null };
  }

  const jit = await pass.api(client =>
    mintJit(client, scope, { ...runner, workFolder: options.workFolder })
  );

  return jit
    ? { env: renderCiEnv({ jitConfig: jit.encoded }), id: jit.runner.id }
    : null;
};

/**
 * Applies the pool's CPU and memory limits, or the install's when the pool
 * sets none, to a slot's unit and to its user's slice, where its rootless
 * Docker runs. Set before every start, so an option that was unset goes back
 * to the install's value. The current limits stay when this fails.
 *
 * @param {GithubPass} pass - The pass
 * @param {RunnerSlot} slot - The slot
 * @returns {Promise<void>}
 */
const limit = async (pass, slot) => {
  const install = pass.manifest.github;
  const memory = pass.options.memory ?? install?.memoryMax;
  const cpu = pass.options.cpu ?? install?.cpuQuota;
  const properties = [
    ...(memory ? [`MemoryMax=${memory}`] : []),
    ...(cpu ? [`CPUQuota=${cpu}`] : []),
  ];
  const uid = install?.slots.find(item => item.n === slot.n)?.uid;

  if (properties.length === 0 || !pass.deps.driver.setProperties) {
    return;
  }

  for (const unit of [ciUnit(slot.n), ...(uid ? [`user-${uid}.slice`] : [])]) {
    try {
      await pass.deps.driver.setProperties(unit, properties);
    } catch (error) {
      pass.log.warn({ err: error, unit }, 'setting runner limits failed');
    }
  }
};

/**
 * Starts a slot with a fresh registration. The intended name is stored
 * first, so a registration whose answer was lost is still found by name and
 * deleted. The config goes to a file only the daemon and systemd read.
 *
 * @param {GithubPass} pass - The pass
 * @param {{ slot: RunnerSlot, next: GithubSlotStatus, unit: UnitState }}
 * target - The slot, its status (changed in place) and its unit
 * @param {{ prefix: string, node: string }} names - The name prefix and the
 * node's name
 * @returns {Promise<boolean>} Whether it started
 */
export const startSlot = async (pass, { slot, next, unit }, names) => {
  const scope = pass.memo.scope;

  if (!scope?.allowed) {
    return false;
  }

  const name = `${names.prefix}${slot.n}-${newShortCode(6).toLowerCase()}`;
  const labels = runnerLabels(pass.options, {
    arch: pass.manifest.github?.arch ?? 'x64',
    node: names.node,
  });

  await pass.ctx.services.runners.recordSlotStatus(pass.pool.id, slot.n, {
    ...next,
    state: 'registering',
    runnerName: name,
    registrationId: null,
  });

  const made = await registration(pass, {
    name,
    labels,
    groupId: scope.groupId,
  });

  if (!made) {
    return false;
  }

  const file = pass.layout.ciEnv(slot.n);
  const unitName = ciUnit(slot.n);

  try {
    await pass.deps.files.write(file, made.env, 0o600);
    await limit(pass, slot);

    if (unit.activeState === 'failed') {
      await pass.deps.driver.resetFailed(unitName);
    }

    await pass.deps.driver.start(unitName);
  } catch (error) {
    await pass.deps.files.remove(file);

    if (made.id) {
      await pass.deregister(made.id);
    }

    throw error;
  }

  Object.assign(next, {
    state: 'registering',
    activeState: 'activating',
    runnerName: name,
    registrationId: made.id,
    startedAt: pass.now,
    job: null,
    exitCode: null,
    deregisteredAt: null,
    idleSince: pass.now,
    workerSince: null,
  });

  return true;
};
