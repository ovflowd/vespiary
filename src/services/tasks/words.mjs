// Work for issue text that somebody who is not on Vespiary may have written.
// The mark, `issueTask`, stays on all work that continues it, so that only a
// person approves its landing. It is `true` where the job reads the issue, as
// untrusted data, and `'held'` where it is held the same but is not told its
// text: a job with such an issue linked or added to its task, one that quotes
// such work, or one that repairs it. `issueRead` says that a job reads the text
// of its task's issue, whoever wrote it.

import { hasErrorCode } from '#core/errors.mjs';
import { orchestratorOfScope } from '#orchestrator/instances.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import { forUpdate, sqlList } from '#store/sql.mjs';

import { OUTSIDE_REQUESTS_NAMESPACE } from '../constants.mjs';
import { sessionMayHoldOutside } from '../issues/outside-session.mjs';
import { getValue } from '../kv.mjs';
import { lineageSources } from '../queue/self-started.mjs';

/** @import { Actor, Project, QueueDeps, ServiceDeps } from '../types.d.ts' */
/**
 * Start of a task added from an issue says that its job reads it, and whoever
 * read the issue's editors whether its work is held.
 *
 * @typedef {Actor & { issueTask?: true | 'held', issueRead?: boolean }} Starter
 */

const HELD = 'held';

/** How a job comes to carry what another one was told. */
const HEIRS =
  "('parent', 'reviewOf', 'fixOf', 'rerunOf', 'retryOf', 'followUpOf')";

/**
 * @param {unknown[]} marks - Marks, where there are any
 * @returns {true | 'held' | undefined} The one that says most
 */
const strongest = marks => {
  if (marks.includes(true)) {
    return true;
  }

  return marks.includes(HELD) ? HELD : undefined;
};

/**
 * @param {Pick<ServiceDeps, 'store'>} deps - The store
 * @param {unknown[]} ids - Jobs
 * @returns {Promise<{ mark: true | 'held' | undefined, read: boolean }>} The
 * mark among them, and whether one of them reads its issue
 */
const marksOf = async ({ store }, ids) => {
  if (ids.length === 0) {
    return { mark: undefined, read: false };
  }

  const rows = await store.all(
    `SELECT metadata FROM jobs WHERE id IN ${sqlList(ids)}`,
    /** @type {string[]} */ (ids)
  );
  const all = rows.map(row => fromJson(row.metadata, {}));

  return {
    mark: strongest(all.map(metadata => metadata.issueTask)),
    read: all.some(metadata => metadata.issueRead),
  };
};

/**
 * An agent that read such text can name another request, or none, and can close
 * the one it read it under first. So an orchestrator's jobs are held while its
 * conversation may hold the text, and every orchestrator's while a request
 * under which one read it is open.
 *
 * @param {QueueDeps} deps - Transaction
 * @param {Starter} actor - Who queues a job
 * @returns {Promise<boolean>} Whether outside issue text may have reached it
 */
const readOutside = async (deps, { principal, issueRequestId }) => {
  const orchestrator = orchestratorOfScope(principal);

  if (orchestrator) {
    const kept = await sessionMayHoldOutside(
      getValue.bind(null, deps),
      orchestrator
    );
    const open = await deps.store.get(
      `SELECT 1 AS found FROM kv JOIN requests r ON r.id = kv.key
       WHERE kv.namespace = ? AND r.status = 'open' LIMIT 1`,
      [OUTSIDE_REQUESTS_NAMESPACE]
    );

    if (kept || open) {
      return true;
    }
  }

  if (!issueRequestId) {
    return false;
  }

  const read = await getValue(deps, OUTSIDE_REQUESTS_NAMESPACE, issueRequestId);

  return Boolean(read);
};

/**
 * Notes whose words the linked issues give a new job. Outside ones hold its
 * work, and people on Vespiary who wrote them asked for it too.
 *
 * @param {QueueDeps} deps - Queue services
 * @param {Starter} actor - Who queues it
 * @param {string | null} links - Its links as stored
 * @param {Project} project - Its project
 * @returns {Promise<Starter>} The actor, with what the issues add
 */
export const withIssueWriters = async (deps, actor, links, project) => {
  const stored = fromJson(links, null);
  const written = await deps.issues.linkedWriters(stored, project);
  // A job that is told the text of an issue needs proof of whose it is.
  const outside = written?.outside ?? Boolean(actor.issueRead);

  if (outside) {
    const read = actor.issueRead || actor.issueTask === true;

    return { ...actor, issueTask: read ? true : HELD };
  }

  if (!written?.people.length) {
    return actor;
  }

  const askedFor = [...new Set([actor.askedFor ?? [], written.people].flat())];

  return { ...actor, askedFor };
};

/** Only Vespiary sets the marks: what a caller sends is dropped.
 * @param {QueueDeps} deps - Transaction
 * @param {Parameters<typeof lineageSources>[0]} data - New job
 * @param {Starter} actor - Who queues it */
export const keepIssueWork = async (deps, data, actor) => {
  const { metadata } = data;
  delete metadata.issueTask;
  delete metadata.issueRead;

  const inherited = await marksOf(deps, lineageSources(data, actor.by));
  const asked = await readOutside(deps, actor);
  const mark = strongest([
    actor.issueTask,
    inherited.mark,
    asked ? HELD : undefined,
  ]);

  if (mark) {
    metadata.issueTask = mark;
  }

  if (actor.issueRead || inherited.read) {
    metadata.issueRead = true;
  }
};

/**
 * @param {Pick<ServiceDeps, 'store'>} deps - Transaction
 * @param {string} id - A job
 * @returns {Promise<string[]>} It and every job that already comes from it
 */
const heirsOf = async ({ store }, id) => {
  const ids = new Set([id]);
  let batch = [id];

  while (batch.length > 0) {
    const rows = await store.all(
      `SELECT id FROM jobs WHERE review_root IN ${sqlList(batch)} OR id IN (
         SELECT job_id FROM job_relations
         WHERE relation IN ${HEIRS} AND related_id IN ${sqlList(batch)})`,
      [...batch, ...batch]
    );
    batch = rows.map(row => String(row.id)).filter(heir => !ids.has(heir));

    for (const heir of batch) {
      ids.add(heir);
    }
  }

  return [...ids];
};

/** Hold jobs that were not told the issue.
 * @param {Pick<ServiceDeps, 'store'>} deps - Transaction
 * @param {string[]} ids - The jobs */
export const holdIssueWork = async ({ store }, ids) => {
  const rows = await store.all(
    `SELECT id, metadata FROM jobs WHERE id IN ${sqlList(ids)}${forUpdate(store)}`,
    ids
  );

  for (const row of rows) {
    const metadata = fromJson(row.metadata, {});

    if (!metadata.issueTask) {
      await store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
        toJson({ ...metadata, issueTask: HELD }),
        row.id,
      ]);
    }
  }
};

/** Notes whose issue text a job is about to be told, before it gets it: it can
 * have changed since the job was queued. Outside text holds the job and what
 * already comes from it; people on Vespiary who wrote it asked for the work too.
 * @param {Pick<ServiceDeps, 'store' | 'tx'>} deps - The store
 * @param {string} job - The job
 * @param {{ outside: boolean, people: string[] }} written - Whose words
 * @returns {Promise<void>} */
export const keepWriters = (deps, job, { outside, people }) =>
  deps.tx.run(async () => {
    if (outside) {
      const heirs = await heirsOf(deps, job);
      await holdIssueWork(deps, heirs);

      return;
    }

    const row = await deps.store.get(
      `SELECT metadata FROM jobs WHERE id = ?${forUpdate(deps.store)}`,
      [job]
    );

    if (!row || people.length === 0) {
      return;
    }

    const metadata = fromJson(row.metadata, {});
    const askedFor = [...new Set([metadata.askedFor ?? [], people].flat())];
    await deps.store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
      toJson({ ...metadata, askedFor }),
      job,
    ]);
  });

/** A clean-up is told what reviewers and agents wrote about other work.
 * @param {Pick<ServiceDeps, 'store'>} deps - Transaction
 * @param {string} job - The clean-up
 * @param {{ id: string, workId: string, reviewId: string }[]} items - What it
 * quotes */
export const keepQuotedIssueWork = async (deps, job, items) => {
  const ids = items.map(item => item.id);
  const rows = await deps.store.all(
    `SELECT filed_by FROM review_followups WHERE filed_by IS NOT NULL AND id IN ${sqlList(ids)}`,
    ids
  );
  const sources = [
    ...items.flatMap(item => [item.workId, item.reviewId]),
    ...rows.flatMap(row => String(row.filed_by).split(',')),
  ].filter(Boolean);
  const { mark } = await marksOf(deps, [...new Set(sources)]);

  if (mark) {
    await holdIssueWork(deps, [job]);
  }
};

/** A red step on a commit that issue work landed is repaired as such work, and
 * so is what follows in the same repair.
 * @param {Pick<ServiceDeps, 'store'>} deps - Transaction
 * @param {string} job - Job of a CI repair
 * @param {{ project: string, repair: string, sha: string, entry?: string }} red
 * Its repair, the commit that is red, and the work that landed it, as a batch
 * only names its last commit */
export const keepRepairedIssueWork = async (
  deps,
  job,
  { project, repair, sha, entry = '' }
) => {
  const landed = await deps.store.all(
    `SELECT target, data FROM audit
     WHERE action IN ('merge.landed','merge.landed-equivalent')
       AND ((data ->> 'new') = ? OR target = ?)`,
    [sha, entry]
  );
  const before = await deps.store.all(
    `SELECT id FROM jobs WHERE project_id = ? AND (metadata ->> 'ciRepair') = ?`,
    [project, repair]
  );
  const sources = [
    ...(entry ? [entry] : []),
    ...landed.flatMap(row => [
      row.target,
      ...(fromJson(row.data, {}).batch ?? []),
    ]),
    ...before.map(row => row.id),
  ];
  const { mark } = await marksOf(deps, sources);

  if (mark) {
    await holdIssueWork(deps, [job]);
  }
};

/**
 * @param {{ get: (id: string) => Promise<{ metadata: Record<string, unknown> }> }} jobs
 * - Jobs
 * @param {string} id - A job
 * @returns {Promise<boolean>} Whether it is there and carries the mark now
 */
export const isIssueWork = async (jobs, id) => {
  try {
    const { metadata } = await jobs.get(id);

    return Boolean(metadata.issueTask);
  } catch (error) {
    if (!hasErrorCode(error, 'E_NOT_FOUND')) {
      throw error;
    }

    return false;
  }
};
