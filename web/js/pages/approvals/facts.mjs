import { useRef } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { vespiaryWorded } from '../../lib/approvals.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { useProjects } from '../../lib/resources.mjs';

/** @import { ApprovalFacts } from '../../components/approval-card.mjs' */

/** How many jobs one request names. */
const JOBS_PER_REQUEST = 100;

/**
 * Loads jobs by id. One that is gone, or fails to load, is left out: its
 * card then links the bare id.
 *
 * @param {string[]} ids - The job ids
 * @param {AbortSignal} signal - Cancels the requests
 * @returns {Promise<Map<string, any>>} The jobs by id
 */
const loadJobs = async (ids, signal) => {
  const jobs = new Map();
  for (let i = 0; i < ids.length; i += JOBS_PER_REQUEST) {
    const params = new URLSearchParams({
      view: 'summary',
      limit: String(JOBS_PER_REQUEST),
      ids: ids.slice(i, i + JOBS_PER_REQUEST).join(','),
    });
    const page = await api
      .get(`/jobs?${params}`, { signal })
      .catch(() => ({ jobs: [] }));
    for (const job of page.jobs) {
      jobs.set(job.id, job);
    }
  }
  return jobs;
};

/**
 * Loads the write backs the approvals cover: the pending ones, or a
 * project's latest.
 *
 * @param {string} scope - `pending`, a project's name, or empty for none
 * @param {AbortSignal} signal - Cancels the request
 * @returns {Promise<any[]>} The writes
 */
const loadWrites = async (scope, signal) => {
  if (!scope) {
    return [];
  }

  const params = new URLSearchParams(
    scope === 'pending' ? { state: 'pending' } : { project: scope }
  );
  params.set('limit', '500');
  const writes = [];
  while (!signal.aborted) {
    const page = await api.get(`/sources/writes?${params}`, { signal });
    writes.push(...page.writes);
    if (page.writes.length < 500) {
      break;
    }
    params.set('before', page.writes.at(-1).id);
  }
  return writes;
};

/**
 * Names by id.
 *
 * @param {{ id: string, name: string }[] | undefined} list - Projects or
 * nodes
 * @returns {Map<string, string>} Their names
 */
const namesOf = list => new Map((list ?? []).map(item => [item.id, item.name]));

/**
 * Loads what the approval cards show beside each approval: its job, the
 * project and node by name, and the write back a `source.write` covers. A
 * project or node named in the detail counts only for Vespiary's own kinds:
 * any other detail is the requester's say-so. The jobs last loaded stay
 * shown while the list's change reloads them.
 *
 * @param {any[]} approvals - The approvals shown
 * @param {string} writes - Which write backs to load: `pending`, a project's
 * name, or empty for none
 * @returns {(approval: any) => ApprovalFacts} The facts of one approval
 */
export const useApprovalFacts = (approvals, writes) => {
  /** @type {string[]} */
  const ids = [
    ...new Set(approvals.flatMap(item => (item.jobId ? [item.jobId] : []))),
  ];
  const jobs = useResource(signal => loadJobs(ids, signal), [ids.join(',')], {
    events: ['job.*'],
  });
  const lastJobs = useRef(/** @type {Map<string, any>} */ (new Map()));
  if (jobs.data) {
    lastJobs.current = jobs.data;
  }
  const projects = useProjects();
  const nodes = useResource(signal => api.get('/nodes', { signal }), []);
  const covered = useResource(signal => loadWrites(writes, signal), [writes], {
    events: ['source.updated'],
  });
  const list = /** @type {any[]} */ (projects.data?.projects ?? []);
  const byId = new Map(list.map(item => [item.id, item]));
  const nodeNames = namesOf(nodes.data?.nodes);

  return approval => {
    const job = lastJobs.current.get(approval.jobId);
    const write =
      (covered.data ?? []).find(item => item.approvalId === approval.id) ??
      null;
    const own = vespiaryWorded(approval.kind) ? approval.detail : {};

    const id = job?.projectId ?? write?.projectId;
    const project = byId.get(id);
    return {
      job,
      write,
      project,
      projectName: project?.name ?? own.project ?? id,
      nodeName:
        nodeNames.get(own.node ?? write?.nodeId ?? job?.leaseNode) ?? null,
    };
  };
};
