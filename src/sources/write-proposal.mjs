import { collapseWhitespace, truncate } from '#core/text.mjs';
import { MAX_LIST_LIMIT, SOURCE_WRITE_KIND } from '#services/constants.mjs';

import { projectRoot, snapshotState, writeTarget } from './manager.mjs';
import { syncOptions } from './snapshot.mjs';
import { codeSpan, describeChanges } from './summary.mjs';
import { changeSet } from './writes.mjs';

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
 * @param {{ action: string }[]} changes - What a write back changes
 * @returns {number} How many files it deletes
 */
const deletions = changes =>
  changes.filter(change => change.action === 'delete').length;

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
        deletes: deletions(set.changes),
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
