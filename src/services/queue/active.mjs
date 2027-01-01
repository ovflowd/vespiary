import { conflict } from '#core/errors.mjs';
import { cutText } from '#core/text.mjs';
import { gitEnvironmentFrom } from '#executor/git.mjs';
import { withCopy } from '#executor/verified-repo.mjs';
import { reviewPaths } from '#executor/worktree.mjs';
import { boundResultText } from '#src/review/contract.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import { readPush } from '#web/lib/push-outcome.mjs';

import { recordFailures, recordLost } from '../check-history.mjs';
import { publishedJob } from '../ci-receipt.mjs';
import { ACTIVE_STATES_SQL, RESULT_SUMMARY_MAX } from '../constants.mjs';
import { completionOutcome, toJob } from '../job-model.mjs';
import { suggestMemories } from '../memories.mjs';
import { closeObsolete } from '../request-maintenance.mjs';
import { onCompletion } from '../review/completion.mjs';
import { fileKnownChecks } from '../review/known-checks.mjs';
import { sha } from '../review/verdict.mjs';
import { retainUsageLease, startUsage } from '../usage-lease.mjs';
import { applyFailure } from './failure.mjs';
import { nodeNames } from './job-node.mjs';
import { recordMemory } from './memory.mjs';
import { runningMetadata } from './metadata.mjs';
import { references } from './relations.mjs';
import { assertReviewActive } from './review-stop.mjs';
import {
  assertHolder,
  jobSubject,
  lockJob,
  lockSeriesJob,
  reload,
  revokeJobTokens,
} from './rows.mjs';

/** @import { launchLimits } from '#executor/controls.mjs' */
/** @import { output } from 'zod' */
/** @import { PushFields } from '#web/lib/push-outcome.mjs' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { FailureKind, Job, JobFailure, JobResult, QueueDeps } from '../types.d.ts' */
/** @import { RunResult } from '#store/types.d.ts' */

/**
 * Keep the diagnosis and the once-per-job retry even across daemon restarts.
 * @param {QueueDeps} deps - Queue storage
 * @param {Row} row - Held job
 * @param {FailureKind} kind - What ended the attempt
 * @param {number} [retry] - Next memory estimate, when retry remains
 * @returns {Promise<RunResult>} The outcome of the
 * update
 */
const storeFailureKind = ({ store }, row, kind, retry) =>
  store.run(
    'UPDATE jobs SET failure_kind = ?, memory_retry = COALESCE(memory_retry, ?) WHERE id = ?',
    [kind, retry ?? null, row.id]
  );

/**
 * Extends a lease. The caller must stop the work on `E_CONFLICT`: its token
 * no longer holds the job.
 *
 * @param {QueueDeps} deps - The store, clock and lease TTL
 * @param {string} id - The job id
 * @param {string} token - The lease token
 * @returns {Promise<{ leaseExpiresAt: number, leaseTtlMs: number }>} The new expiry
 */
export const heartbeat = async ({ store, clock, leaseTtlMs }, id, token) => {
  const leaseExpiresAt = clock.now() + leaseTtlMs;
  const result = await store.run(
    `UPDATE jobs SET lease_expires_at = ? WHERE id = ? AND lease_token = ? AND state IN ${ACTIVE_STATES_SQL}`,
    [leaseExpiresAt, id, token]
  );

  if (result.changes === 0) {
    throw conflict(`job ${id} lease lost`);
  }

  return { leaseExpiresAt, leaseTtlMs };
};

/**
 * Marks a leased job running, with its process and branch.
 *
 * @param {QueueDeps} deps - The store, transactor, clock and lease TTL
 * @param {string} id - The job id
 * @param {string} token - The lease token
 * @param {{ usedAccountId?:string|null, usedAccountLabel?:string|null,attempt?: string, limits?: output<typeof launchLimits>, pid?: number | null, branch?: string | null, acp?: { version?: string, fallback?: string } }} [info] - The
 * agent's pid and the branch it works on, and what the job keeps of the ACP
 * adapter
 * @returns {Promise<Job>} The job
 */
export const markRunning = async (deps, id, token, info = {}) => {
  const { store, tx, clock, leaseTtlMs } = deps;
  const { pid = null, branch = null } = info;

  return tx.run(async () => {
    const row = await lockJob(deps, id);

    assertHolder(row, token);
    if (row.state === 'leased') {
      await assertReviewActive(deps, row.kind, id);
    }
    await startUsage(deps, row, info.attempt);

    const now = clock.now();

    await store.run(
      `UPDATE jobs SET state = 'running', error = NULL, metadata=?, pid = ?, branch = COALESCE(?, branch), started_at = COALESCE(started_at, ?),
         lease_expires_at = ?, updated_at = ?
       WHERE id = ? AND lease_token = ?`,
      [
        runningMetadata(row, info),
        pid,
        branch,
        now,
        now + leaseTtlMs,
        now,
        id,
        token,
      ]
    );

    if (row.state === 'leased') {
      await tx.append('job.started', jobSubject(row), {
        jobId: id,
        projectId: row.project_id,
        title: row.title,
        nodeId: row.lease_node,
        pid,
        ...(info.limits && { limits: info.limits }),
      });
    } else if (info.limits?.cpu) {
      // Reviews register as running before their wrapper may start.
      await tx.append('job.limits', jobSubject(row), {
        jobId: id,
        projectId: row.project_id,
        nodeId: row.lease_node,
        limits: info.limits,
      });
    }

    return reload(deps, id);
  });
};

/**
 * Notes up to which commit a job's branch is final: where the job started,
 * later its own final commits. Vespiary never writes those again, so a job
 * that continues after a crash pushes the same ones.
 *
 * @param {QueueDeps} deps - The store and transactor
 * @param {string} id - The job id
 * @param {string} token - The lease token
 * @param {{ commit: string, others?: string[] }} note - The newest final
 * commit, and at the start what other branches of a folder have
 * @returns {Promise<void>}
 */
export const recordFinalCommit = (deps, id, token, note) =>
  deps.tx.run(async () => {
    const row = await lockJob(deps, id);
    assertHolder(row, token);
    const metadata = fromJson(row.metadata, {});
    metadata.finalCommits = { ...metadata.finalCommits, ...note };
    await deps.store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
      toJson(metadata),
      id,
    ]);
  });

/**
 * Older nodes omit the diff. Read only the leased review's pinned commits,
 * outside the write transaction, then recheck the lease at completion.
 * @param {QueueDeps} deps - Leader storage and repositories
 * @param {string} id - Job id
 * @param {string} token - Lease token
 * @param {JobResult} result - Executor evidence
 * @returns {Promise<unknown>} The files the review changed
 */
async function recoverReviewFiles({ store, paths }, id, token, result) {
  const { reviewFiles, baseCommit } = result.metadata ?? {};
  if (
    (reviewFiles !== undefined && reviewFiles !== null) ||
    !sha.safeParse(baseCommit).success ||
    !/^```vespiary-(review|triage)\r?$/m.test(
      result.resultText || result.resultSummary || ''
    )
  ) {
    return reviewFiles;
  }
  const row = await store.get(
    `SELECT j.metadata, p.source_kind, p.source, p.name
     FROM jobs j JOIN projects p ON p.id = j.project_id
     WHERE j.id = ? AND j.lease_token = ? AND j.kind = 'review'`,
    [id, token]
  );
  if (!row) {
    return;
  }
  const { reviewBase, reviewCommit } = fromJson(row.metadata, {});
  if (reviewCommit !== baseCommit || !sha.safeParse(reviewBase).success) {
    return;
  }
  const repoDir =
    row.source_kind === 'path' ? row.source : paths.repo(row.name);
  const at = {
    repoDir,
    env: gitEnvironmentFrom(process.env),
    home: paths.home,
  };
  // A copy of the daemon's, where each id is that of its content.
  return withCopy(at, [String(reviewBase), reviewCommit], run =>
    reviewPaths(reviewBase, reviewCommit, run)
  ).catch(() => undefined);
}

/**
 * What whoever watches the queue hears about the branch of finished work: a
 * job can succeed and still leave its commit on the node that ran it.
 *
 * @param {PushFields} push - Branch outcome
 * @param {string | undefined} node - The node that ran it, as this one knows
 * it: a satellite writes the text of the outcome itself
 * @returns {Record<string, unknown>} Event data
 */
const pushNote = (push, node) => {
  const unpushed = readPush(push);
  return {
    branchNotPushed: Boolean(unpushed),
    pushSkipped: push.pushSkipped,
    pushCause: unpushed?.cause,
    savedOn: unpushed?.node ? node : undefined,
  };
};

/**
 * Marks a job succeeded and keeps its result.md.
 *
 * @param {QueueDeps} deps - The store, transactor and clock
 * @param {string} id - The job id
 * @param {string} token - The lease token
 * @param {JobResult} [result] - Exit code, summary, result.md and metadata
 * to merge
 * @returns {Promise<Job>} The job
 */
export const complete = async (deps, id, token, result = {}) => {
  const reviewFiles = await recoverReviewFiles(deps, id, token, result);

  const job = await deps.tx.run(async () => {
    const row = await lockSeriesJob(deps, id);

    assertHolder(row, token);
    await startUsage(deps, row, result.attempt);

    const now = deps.clock.now();
    const { issueText, checkedOutBase, ...rest } = result.metadata ?? {};
    // Evidence of this attempt alone, which `publishedJob` reads.
    delete rest.replacedCommit;
    const input = { ...result, metadata: { ...rest, reviewFiles } };
    const { metadata, branch, round, ...push } = completionOutcome(row, input);
    await recordChecks(deps, row, metadata);

    // After the checks, as its insert shares the project lock they take alone.
    await publishedJob(deps, row, result.metadata ?? {});
    await recordMemory(deps, row, result.memory);
    const completed = { ...result, metadata, round };
    await onCompletion(deps, { ...row, branch }, completed, now);
    await deps.store.run(
      `UPDATE jobs SET state = 'succeeded', branch = ?, exit_code = ?, result_summary = ?, error = NULL, finished_at = ?,
         updated_at = ?, lease_token = NULL, lease_expires_at = NULL, metadata = ?, checked_out_base = ? WHERE id = ? AND lease_token = ?`,
      [
        branch,
        result.exitCode ?? 0,
        cutText(result.resultSummary ?? '', RESULT_SUMMARY_MAX) || null,
        now,
        now,
        toJson(metadata),
        typeof checkedOutBase === 'string' ? checkedOutBase : null,
        id,
        token,
      ]
    );

    const text = result.resultText ?? result.resultSummary ?? '';
    await references(deps, row, text);
    if (result.resultText) {
      await deps.store.run(
        `INSERT INTO job_results (job_id, text, at) VALUES (?, ?, ?)
         ON CONFLICT (job_id) DO UPDATE SET text = excluded.text, at = excluded.at`,
        [id, boundResultText(result.resultText), now]
      );
    }

    await stageFinish(deps, { ...toJob(row), metadata }, issueText);
    await closeObsolete(deps, id);
    await revokeJobTokens(deps, id);
    const node = await deps.store.get('SELECT name FROM nodes WHERE id = ?', [
      row.lease_node,
    ]);
    await deps.tx.append('job.succeeded', jobSubject(row), {
      jobId: id,
      projectId: row.project_id,
      nodeId: row.lease_node,
      title: row.title,
      ...pushNote(push, node?.name),
    });

    return reload(deps, id);
  });
  const summary = result.resultText || result.resultSummary || '';
  void suggestMemories(deps, job, summary);
  void drainIssues(deps, id);
  return job;
};

/**
 * Records a failed attempt: requeued with backoff, parked once attempts run
 * out, or failed when not retryable.
 *
 * @param {QueueDeps} deps - The store, transactor, clock and backoff
 * @param {string} id - The job id
 * @param {string} token - The lease token
 * @param {JobFailure} failure - What went wrong; retryable by default
 * @returns {Promise<Job>} The job
 */
export const fail = async (deps, id, token, failure) => {
  return deps.tx.run(async () => {
    const row = await lockJob(deps, id);

    assertHolder(row, token);
    await startUsage(deps, row, failure.attempt);
    if (failure.acp) {
      row.metadata = runningMetadata(row, { acp: failure.acp });
      await deps.store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
        row.metadata,
        id,
      ]);
    }
    const retry = await recordMemory(deps, row, failure.memory);
    const kind = failure.memory?.oom ? 'memory' : failure.kind;
    if (kind) {
      await storeFailureKind(deps, row, kind, retry);
    }
    const evidence = failure.checkRuns;
    const runs = await fileKnownChecks(deps, row, evidence);
    // Its insert shares a lock on the project that the calls above want alone.
    await recordFailures(deps, row, {
      evidence,
      runs,
      kind,
      failed: true,
    });
    await applyFailure(deps, row, {
      error: failure.error,
      checkRuns: failure.checkRuns,
      gateFailureSummary: failure.gateFailureSummary,
      memoryRetry: retry !== undefined,
      memoryFailure: failure.memory?.oom,
      credentialWait: kind === 'git-credentials' && row.state === 'leased',
      connectionLost: kind === 'connection',
      retryable: failure.retryable ?? true,
      exitCode: failure.exitCode,
      baseMoved: failure.baseMoved,
      modelRejected: failure.modelRejected,
      ...waitOf(kind, failure.usageLimited),
      guardToken: token,
    });

    return reload(deps, id);
  });
};

/**
 * A node sends a full disk as a wait that costs no attempt, which every release
 * of the primary takes. This one counts such retries on their own.
 *
 * @param {string | undefined} kind - What ended the job
 * @param {JobFailure['usageLimited']} usageLimited - The wait it asks for
 * @returns {{ diskFull?: true, usageLimited?: JobFailure['usageLimited'] }}
 * Which of the two it is
 */
const waitOf = (kind, usageLimited) =>
  kind === 'disk' && usageLimited ? { diskFull: true } : { usageLimited };

/**
 * Take the leases back in one transaction.
 *
 * @param {QueueDeps} deps - The store, transactor, clock and backoff
 * @returns {Promise<{ requeued: string[], parked: string[], lost: Row[] }>} The
 * jobs reclaimed, by outcome, and as their nodes held them
 */
const reclaimLeases = deps =>
  deps.tx.run(async () => {
    // Give satellites a full period to reconnect after a primary restart.
    if (deps.clock.now() - deps.startedAt < deps.leaseTtlMs) {
      return { requeued: [], parked: [], lost: [] };
    }
    const skipLocked =
      deps.store.driver === 'postgres' ? ' FOR UPDATE SKIP LOCKED' : '';
    const rows = await deps.store.all(
      `SELECT * FROM jobs WHERE state IN ${ACTIVE_STATES_SQL} AND lease_expires_at < ?${skipLocked}`,
      [deps.clock.now()]
    );
    /** @type {{ requeued: string[], parked: string[] }} */
    const reclaimed = { requeued: [], parked: [] };

    const names = await nodeNames(
      deps,
      rows.map(row => /** @type {string|null} */ (row.lease_node))
    );

    for (const row of rows) {
      await retainUsageLease(deps, row);
      await storeFailureKind(deps, row, 'connection');
      const outcome = await applyFailure(deps, row, {
        error: `${names.get(String(row.lease_node)) ?? 'A node'} lost its connection`,
        connectionLost: true,
        retryable: true,
        guardToken: row.lease_token,
      });

      reclaimed[outcome === 'parked' ? 'parked' : 'requeued'].push(row.id);
    }

    return { ...reclaimed, lost: rows };
  });

/**
 * Requeues (or parks) every leased or running job whose lease expired: its
 * node crashed or lost contact. Safe to call from every node at any time.
 *
 * @param {QueueDeps} deps - The store, transactor, clock and backoff
 * @returns {Promise<{ requeued: string[], parked: string[] }>} The jobs
 * reclaimed, by outcome
 */
export const reclaimExpired = async deps => {
  const { lost, ...reclaimed } = await reclaimLeases(deps);
  await recordLost(deps, lost);
  return reclaimed;
};

/**
 * Stage issue delivery alongside successful write-mode completion.
 * @param {QueueDeps} deps - Queue services
 * @param {Job} job - Completed job
 * @param {unknown} issueText - Git text supplied by the executor
 */
async function stageFinish(deps, job, issueText) {
  const { commits, commit, mergeBranch, subjectBody } = job.metadata;
  if (job.mode !== 'rw' || typeof commits !== 'number' || commits < 1) {
    return;
  }
  const text = [mergeBranch, issueText, subjectBody]
    .filter(value => typeof value === 'string')
    .join('\n');
  await deps.issues.stageOutcome(job, 'finish', { commit, text });
}

/**
 * Try immediate delivery while the lifecycle worker handles retries.
 * @param {QueueDeps} deps - Queue services
 * @param {string} id - Completed job
 */
async function drainIssues(deps, id) {
  try {
    await deps.issues.drain();
  } catch {
    deps.log.warn({ jobId: id }, 'Will retry pending issue outcome');
  }
}

/** @param {QueueDeps} deps - Primary
 * @param {Row} row - Locked job
 * @param {Row} metadata - Stored job evidence */
async function recordChecks(deps, row, metadata) {
  const { checkRuns: evidence, baseCommit: tested } = metadata;
  const { mergeReport: verdicts } = metadata;
  const runs = await fileKnownChecks(deps, row, evidence);
  // Last, for the same reason as in `fail`.
  await recordFailures(deps, row, { evidence, runs, tested, verdicts });
}
