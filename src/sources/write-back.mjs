import { hasErrorCode } from '#core/errors.mjs';
import { createKeyedLocks, every } from '#core/schedule.mjs';
import { collapseWhitespace, cutText, truncate } from '#core/text.mjs';
import { MAX_LIST_LIMIT, SOURCE_WRITE_KIND } from '#services/constants.mjs';

import {
  APPLYING_STALE_MS,
  WRITE_LEASE_MS,
  WRITE_LEASE_PREFIX,
} from './constants.mjs';
import {
  alertOnHostKey,
  projectRemote,
  projectRoot,
  refreshSnapshot,
  snapshotState,
  writeTarget,
} from './manager.mjs';
import { syncOptions } from './snapshot.mjs';
import { codeSpan, describeChanges } from './summary.mjs';
import { applyWrite, changeSet } from './writes.mjs';

/** @import { Project } from '#services/types.d.ts' */
/**
 * @import {
 *   FileRemote,
 *   SourceWrite,
 *   SourcesDeps,
 * } from './types.d.ts'
 */

const APPROVAL_TIMEOUT_SEC = 86_400;
const SUMMARY_MAX = 2000;
const TITLE_CHARS = 120;
const WHERE_CHARS = 200;
const WHERE_HEAD = 60;
const ALERT_PATHS = 5;

// One write per project at a time, from its conflict check to its new
// snapshot: two approved writes checked side by side could both pass, and
// the later one would overwrite the earlier one's change. This lock keeps
// this node's own sweeps apart; a lease in the store keeps nodes apart.
const applying = createKeyedLocks();

/**
 * Whether a write still goes where its approval said: a remote or project
 * edited since would send new files to a folder the approver never saw.
 *
 * @param {SourceWrite} write - The write
 * @param {FileRemote} remote - The remote as it is now
 * @returns {boolean} True when the target is unchanged
 */
const sameTarget = (write, remote) => {
  const now = writeTarget(remote);

  return (
    write.target.host === now.host &&
    (write.target.port ?? null) === now.port &&
    (write.target.share ?? null) === now.share &&
    write.target.root === now.root
  );
};

/**
 * A remote and folder short enough for an approval's first line: a long one
 * keeps its start, with the remote's name, and its end, the folder itself.
 *
 * @param {string} where - `remote:folder`
 * @returns {string} It, or its start and end around `…`
 */
const shortWhere = where =>
  where.length > WHERE_CHARS
    ? `${where.slice(0, WHERE_HEAD)}…${where.slice(where.length - (WHERE_CHARS - WHERE_HEAD - 1))}`
    : where;

/**
 * The first line of a write's approval: where it goes, for which job. The
 * folder and the title are shown as code: neither may turn into a link or
 * formatting in the dashboard or a chat. Each is cut before it is wrapped,
 * never after: a cut through a code span would leave it open, and the
 * change list after it would read as Markdown.
 *
 * @param {FileRemote} remote - The remote
 * @param {{ project: Project, jobId: string, title: string }} job - The
 * project, the job and its title
 * @returns {string} The heading
 */
export const approvalHeading = (remote, { project, jobId, title }) => {
  const where = shortWhere(
    `${remote.name}:${project.source === '.' ? '' : project.source}`
  );
  const shortTitle = truncate(collapseWhitespace(title), TITLE_CHARS);

  return `Write back to ${codeSpan(where)} for project ${project.name} (job ${jobId}, ${codeSpan(shortTitle)})`;
};

/**
 * The write already opened for a job's head commit: a finish that runs
 * again, after a crash before the job settled, must not open a second
 * approval for the same change. Writes are listed newest first, and the
 * finish that runs again does so soon after the first.
 *
 * @param {SourcesDeps} deps - The services
 * @param {{ project: Project, jobId: string, headCommit: string }} job - The
 * project, the job and its head commit
 * @returns {Promise<SourceWrite | null>} The write, or null when none
 */
const openedWrite = async (deps, job) => {
  const writes = await deps.services.sourceWrites.list({
    projectId: job.project.id,
    limit: MAX_LIST_LIMIT,
  });

  return (
    writes.find(
      write => write.jobId === job.jobId && write.headCommit === job.headCommit
    ) ?? null
  );
};

/**
 * Opens the approval for writing a finished job's changes back to its file
 * remote, with the change list in Vespiary's own words. No changes, no
 * approval; a write already opened for the same job and head commit is
 * given back as it is.
 *
 * @param {SourcesDeps} deps - Services, paths, git and the node id
 * @param {{ project: Project, jobId: string, title: string, baseCommit: string, headCommit: string }}
 * job - The project, the job and the commits its branch spans
 * @returns {Promise<SourceWrite | null>} The write, or null without changes
 */
export const proposeWrite = async (deps, job) => {
  const { project } = job;
  const opened = await openedWrite(deps, job);

  if (opened) {
    return opened;
  }

  const remote = await deps.services.fileRemotes.get(
    /** @type {string} */ (project.remoteId)
  );
  const pulled = await snapshotState(deps, project);
  const found = await changeSet(deps.git, deps.paths.repo(project.name), {
    base: job.baseCommit,
    head: job.headCommit,
    smb: remote.kind === 'smb',
    exclude: syncOptions(project.sync).exclude,
    hidden: (pulled?.skipped ?? []).map(entry => entry.path),
  });

  if (found.changes.length === 0) {
    return null;
  }

  const heading = approvalHeading(remote, job);
  const { text, set } = describeChanges(
    found,
    SUMMARY_MAX - heading.length - 1
  );

  if (set.changes.length === 0) {
    return null;
  }

  const approval = await deps.services.approvals.create(
    {
      kind: SOURCE_WRITE_KIND,
      summary: `${heading}\n${text}`,
      detail: {
        project: project.name,
        remote: remote.name,
        files: set.changes.length,
        skipped: set.skipped.length,
        baseCommit: job.baseCommit,
        headCommit: job.headCommit,
      },
      requestedBy: 'vespiary',
      jobId: job.jobId,
      timeoutSec: APPROVAL_TIMEOUT_SEC,
    },
    { system: true }
  );

  return deps.services.sourceWrites.create({
    projectId: project.id,
    remoteId: remote.id,
    jobId: job.jobId,
    nodeId: deps.nodeId,
    approvalId: approval.id,
    baseCommit: job.baseCommit,
    headCommit: job.headCommit,
    target: writeTarget({ ...remote, root: projectRoot(remote, project) }),
    changes: set.changes,
    skipped: set.skipped,
  });
};

/**
 * Audits how a write ended, with ids and counts, never content.
 *
 * @param {SourcesDeps} deps - The services
 * @param {{ write: SourceWrite, project: string }} outcome - The write in its
 * final state and its project's name
 * @returns {Promise<void>}
 */
const auditOutcome = async (deps, { write, project }) => {
  await deps.services.audit.record({
    actor: 'vespiary',
    via: 'daemon',
    action: `source.write.${write.state}`,
    target: write.id,
    data: {
      project,
      remote: write.remoteId,
      job: write.jobId,
      files: write.changes.length,
      conflicts: write.conflicts.length,
    },
  });
};

/**
 * Raises an alert when a write ended in a conflict or failed, so whoever
 * approved it learns the remote was left as it was (or, for a failure, may
 * hold part of it).
 *
 * @param {SourcesDeps} deps - The services
 * @param {{ write: SourceWrite, project: string }} outcome - The write in its
 * final state and its project's name
 * @returns {Promise<void>}
 */
const alertOutcome = async (deps, { write, project }) => {
  if (write.state !== 'conflict' && write.state !== 'failed') {
    return;
  }

  const shown = write.conflicts.slice(0, ALERT_PATHS).join(', ');
  const more =
    write.conflicts.length > ALERT_PATHS
      ? ` and ${write.conflicts.length - ALERT_PATHS} more`
      : '';
  const text =
    write.state === 'conflict'
      ? `The write back of job ${write.jobId} to project ${project} was not made: ${shown}${more} changed on the remote since the snapshot, so ${write.error?.split('; ').at(-1) ?? 'nothing was written'}. Rerun the job on a fresh snapshot.`
      : `The write back of job ${write.jobId} to project ${project} failed: ${write.error ?? 'unknown error'}`;

  await deps.services.eventsLog.append('alert', {
    subject: { kind: 'source-write', id: write.id },
    data: {
      level: write.state === 'conflict' ? 'warning' : 'error',
      kind: `source.write_${write.state}`,
      writeId: write.id,
      jobId: write.jobId,
      projectId: write.projectId,
      text,
    },
  });
};

/**
 * Records how a write ended: audited, and an alert unless it was applied.
 *
 * @param {SourcesDeps} deps - The services
 * @param {{ write: SourceWrite, project: string }} outcome - The write in its
 * final state and its project's name
 * @returns {Promise<void>}
 */
const recordOutcome = async (deps, outcome) => {
  await auditOutcome(deps, outcome);
  await alertOutcome(deps, outcome);
};

/**
 * How a write that stopped short says what it wrote: nothing, unless an
 * earlier attempt, cut off by a crash, may have written part of it.
 *
 * @param {boolean} retried - Whether an earlier attempt was cut off
 * @returns {string} The words
 */
const nothingWritten = retried =>
  retried
    ? 'nothing was written this time, but an earlier attempt that stopped partway may have written some files'
    : 'nothing was written';

/**
 * Fails a write whose remote or project folder changed after its approval
 * was filed, writing nothing, and audits it.
 *
 * @param {SourcesDeps} deps - The services
 * @param {SourceWrite} write - The write, now `applying`
 * @param {{ project: string, retried: boolean }} context - Its project's
 * name, and whether an earlier attempt was cut off
 * @returns {Promise<SourceWrite>} The failed write
 */
const refuseMoved = async (deps, write, { project, retried }) => {
  const outcome = await deps.services.sourceWrites.transition(write.id, {
    from: ['applying'],
    to: 'failed',
    error: `the remote or the project folder changed since the approval; ${nothingWritten(retried)}`,
  });
  await recordOutcome(deps, { write: outcome, project });

  return outcome;
};

/**
 * Fails a write whose project or remote is gone, writing nothing.
 *
 * @param {SourcesDeps} deps - The services
 * @param {SourceWrite} write - The write, now `applying`
 * @param {{ error: unknown, retried: boolean }} context - Why the lookup
 * failed, and whether an earlier attempt was cut off
 * @returns {Promise<SourceWrite>} The failed write
 */
const refuseMissing = async (deps, write, { error, retried }) => {
  const outcome = await deps.services.sourceWrites.transition(write.id, {
    from: ['applying'],
    to: 'failed',
    error: `${cutText(/** @type {Error} */ (error).message, 800)}; ${nothingWritten(retried)}`,
  });
  await recordOutcome(deps, { write: outcome, project: write.projectId });

  return outcome;
};

/**
 * The state change an applied or conflicting write makes.
 *
 * @param {import('./types.d.ts').ApplyResult} result - How applying went
 * @param {boolean} retried - Whether an earlier attempt was cut off
 * @returns {{ from: ['applying'], to: 'applied' | 'conflict', conflicts?: string[], error?: string }}
 * The transition
 */
const resultChange = (result, retried) =>
  result.state === 'conflict'
    ? {
        from: ['applying'],
        to: 'conflict',
        conflicts: result.conflicts,
        error: `files changed on the remote since the snapshot; ${nothingWritten(retried)}`,
      }
    : { from: ['applying'], to: 'applied' };

/**
 * Applies one approved write: the conflict check, the write, then a fresh
 * snapshot. Its outcome is recorded on the write, audited, and alerted
 * unless it was applied.
 *
 * @param {SourcesDeps} deps - Services, paths, tools, git and clock
 * @param {SourceWrite} write - The write, now `applying`
 * @param {{ signal: AbortSignal, retried: boolean }} run - Aborted when the
 * lease is lost, and whether an earlier attempt was cut off
 * @returns {Promise<SourceWrite>} The write in its final state
 */
const applyOne = async (deps, write, { signal, retried }) => {
  const { services } = deps;
  let project;
  let target;

  try {
    project = await services.projects.get(write.projectId);
    target = await projectRemote(deps, project);
  } catch (error) {
    return refuseMissing(deps, write, { error, retried });
  }

  const { remote, credentials } = target;
  let outcome;

  if (!sameTarget(write, remote)) {
    return refuseMoved(deps, write, { project: project.name, retried });
  }

  try {
    const result = await applyWrite({
      home: deps.paths.home,
      project: project.id,
      repoDir: deps.paths.repo(project.name),
      remote,
      credentials,
      tools: deps.tools,
      git: deps.git,
      sync: project.sync,
      clock: deps.clock,
      write,
      signal,
    });

    outcome = await services.sourceWrites.transition(
      write.id,
      resultChange(result, retried)
    );

    if (result.state === 'applied') {
      await refreshSnapshot(deps, project, { force: true });
    }
  } catch (error) {
    if (outcome) {
      deps.log.warn(
        { err: error, writeId: write.id },
        'the snapshot after a write could not be pulled'
      );
    } else {
      outcome = await services.sourceWrites.transition(write.id, {
        from: ['applying'],
        to: 'failed',
        error: cutText(/** @type {Error} */ (error).message, 1000),
      });
      await alertOnHostKey(deps, remote, error);
    }
  }

  await recordOutcome(deps, { write: outcome, project: project.name });

  return outcome;
};

/**
 * Runs `task` while this node holds the store lease on a project's writes,
 * renewed as long as it runs, so two nodes of a cluster never apply writes
 * of one project side by side. Without the lease nothing runs: another node
 * is writing, and a later sweep tries again. A lease lost while the task
 * runs aborts the signal it is given, so it stops before writing.
 *
 * @template T
 * @param {SourcesDeps} deps - The services, logger and node id
 * @param {string} projectId - The project
 * @param {(signal: AbortSignal) => Promise<T>} task - The work
 * @returns {Promise<T | null>} What `task` returns, or null without the
 * lease
 */
const withWriteLease = async (deps, projectId, task) => {
  const { leases } = deps.services;
  const name = `${WRITE_LEASE_PREFIX}${projectId}`;
  const taken = await leases.acquire(name, deps.nodeId, WRITE_LEASE_MS);

  if (!taken.acquired || !taken.lease) {
    return null;
  }

  const { epoch } = taken.lease;
  const lost = new AbortController();
  const renewal = every(
    WRITE_LEASE_MS / 3,
    async () => {
      const held = await leases.renew(name, deps.nodeId, epoch, WRITE_LEASE_MS);

      if (!held) {
        deps.log.warn({ projectId }, 'the lease on a source write was lost');
        lost.abort(
          new Error(
            "this node lost the lease on the project's writes before writing"
          )
        );
      }
    },
    error =>
      deps.log.warn(
        { err: error, projectId },
        'renewing the lease on a source write failed'
      )
  );

  try {
    return await task(lost.signal);
  } finally {
    clearInterval(renewal);

    try {
      await leases.release(name, deps.nodeId, epoch);
    } catch (error) {
      // It runs out on its own; the write's outcome is what matters here.
      deps.log.warn(
        { err: error, projectId },
        'releasing the lease on a source write failed'
      );
    }
  }
};

/**
 * Settles one write by its approval: still pending, nothing; denied or
 * expired, closed; approved, claimed and applied, unless another node is
 * applying a write of the same project, when it waits for a later sweep.
 *
 * @param {SourcesDeps} deps - Services, paths, tools, git, clock and node id
 * @param {SourceWrite} write - A `pending` or `applying` write
 * @returns {Promise<SourceWrite | null>} The settled write, or null while it
 * waits
 */
const settleOne = async (deps, write) => {
  const { services } = deps;
  let approval = null;

  if (write.approvalId) {
    approval = await services.approvals.get(write.approvalId);
  }

  const state = approval?.state ?? 'expired';

  if (write.state === 'pending' && state === 'pending') {
    return null;
  }

  if (write.state === 'pending' && state !== 'approved') {
    return services.sourceWrites.transition(write.id, {
      from: ['pending'],
      to: 'denied',
      error: `approval ${approval?.ref ?? ''} was ${state}`.replace('  ', ' '),
    });
  }

  return applying.run(write.projectId, () =>
    withWriteLease(deps, write.projectId, async signal => {
      const claimed = await services.sourceWrites.transition(write.id, {
        from: [write.state],
        to: 'applying',
        ...(write.state === 'applying'
          ? { before: deps.clock.now() - APPLYING_STALE_MS }
          : {}),
      });

      return applyOne(deps, claimed, {
        signal,
        retried: write.state === 'applying',
      });
    })
  );
};

/**
 * Settles this node's pending writes: an approved one is applied, a denied
 * or expired one is closed with the remote untouched. A write left
 * `applying` by a crash is retried once it is stale; the conflict check makes
 * applying twice safe.
 *
 * @param {SourcesDeps} deps - Services, paths, tools, git, clock and node id
 * @returns {Promise<SourceWrite[]>} The writes this call settled
 */
export const settleWrites = async deps => {
  const open = await deps.services.sourceWrites.list({
    nodeId: deps.nodeId,
    states: ['pending', 'applying'],
    limit: 100,
  });
  const settled = [];

  for (const write of open.toReversed()) {
    try {
      const done = await settleOne(deps, write);

      if (done) {
        settled.push(done);
      }
    } catch (error) {
      // E_CONFLICT: another sweep claimed it first.
      if (!hasErrorCode(error, 'E_CONFLICT')) {
        deps.log.warn(
          { err: error, writeId: write.id },
          'settling a source write failed'
        );
      }
    }
  }

  return settled;
};
