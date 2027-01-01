import { z } from 'zod';

import { failed, jobs, normalize, pages, part, workflows } from './github.mjs';

/** @import { HostRun } from './github.mjs' */
/** @import { Cause, CiHost, StepHost, StepJob, StepRun } from './types.d.ts' */

/** GitHub's own sentences by their start: it can change the advice after it.
 * @type {[string,Cause][]} */
const sentences = [
  [
    'The job was not started because recent account payments have failed',
    'billing',
  ],
  ['The self-hosted runner lost communication with the server', 'runner'],
];
const annotations = z.array(
  z.object({
    message: z
      .string()
      .nullish()
      .transform(
        text => sentences.find(([start]) => text?.startsWith(start))?.[1]
      ),
  })
);
const workflow = z.object({ name: z.string().min(1) });
const comparison = z.object({ status: z.string() });

/** Events that need write access to the repository. */
const trusted = new Set(['push', 'schedule', 'workflow_dispatch']);

/** A fork can have a branch of the same name, and anybody can comment, so the
 * branch in GitHub's list says nothing about who started a run.
 * @param {HostRun} item - Workflow run
 * @returns {boolean} Whether this repository itself started it */
const isOwn = item =>
  trusted.has(item.event ?? '') &&
  Boolean(item.workflow_id) &&
  Boolean(item.repository) &&
  item.head_repository?.id === item.repository?.id;

/** A job that lost its runner or took too long has no step that failed. One
 * without steps never started.
 * @param {z.infer<typeof jobs>['jobs'][number]} job - Finished job
 * @returns {StepJob['result']} What it says about its step */
const resultOf = ({ conclusion, steps }) => {
  if (conclusion === 'success') {
    return 'passed';
  }
  if (!steps?.length) {
    return;
  }
  return conclusion === 'failure' &&
    steps.some(step => step.conclusion === 'failure')
    ? 'failed'
    : 'unclear';
};

/** @param {CiHost['client']} client - GitHub
 * @param {HostRun} item - Workflow run
 * @returns {StepRun[]} Nothing while it runs, if it was cancelled or
 * skipped, or if a stranger may have started it */
const verdictOf = (client, item) => {
  const { id, state, url, skipped } = normalize(client, item, 'workflow');
  const failing = state === 'failing';
  if (!isOwn(item) || (!failing && (state !== 'passing' || skipped))) {
    return [];
  }
  const attempt = item.run_attempt ?? 1;
  return [
    {
      id,
      attempt,
      sha: item.head_sha,
      workflowId: item.workflow_id ?? 0,
      // GitHub can add the ref the file was read from.
      file: item.path?.split('@')[0].split('/').at(-1) ?? '',
      url,
      failing,
      event: item.event ?? '',
      created: item.created_at,
    },
  ];
};

/** @param {CiHost['client']} client - GitHub
 * @param {string} commit - Exact commit
 * @returns {ReturnType<StepHost['at']>} The repository's own runs that a push of
 * it started and that ended with a verdict, and whether one still runs */
async function runsAt(client, commit) {
  const items = await part(`Runs of ${commit.slice(0, 7)}`, () =>
    pages(
      client,
      `/actions/runs?head_sha=${commit}&per_page=100`,
      workflows,
      page => page.workflow_runs
    )
  );
  const own = items.filter(
    item => item.head_sha === commit && item.event === 'push' && isOwn(item)
  );
  return {
    runs: own.flatMap(item => verdictOf(client, item)),
    running: own.some(item => item.status !== 'completed'),
  };
}

/** @param {CiHost['client']} client - GitHub
 * @returns {Parameters<typeof pages>[0]} It, for answers that nobody asks for
 * again */
const keepingNothing = client => ({
  ...client,
  /** As the client reads, but the answer is not kept.
   * @template T
   * @param {string} url - Endpoint
   * @param {z.ZodType<T>} schema - Allowed fields
   * @returns {Promise<T>} Its answer */
  get: (url, schema) => client.get(url, schema, true),
});

/** @param {CiHost} host - Read-only adapter
 * @returns {StepHost} What the records of red steps are made from */
export const stepReaders = ({ client, recent }) => ({
  /** @param {string} name - Watched branch
   * @param {string[]} names - Workflow selection
   * @returns {Promise<StepRun[]>} The repository's own runs that ended with
   * a verdict, newest first */
  async finished(name, names) {
    const runs = await recent(name, names);
    return runs
      .toSorted((a, b) => b.id - a.id)
      .flatMap(item => verdictOf(client, item));
  },
  /** @param {string} commit - Exact commit
   * @returns {ReturnType<StepHost['at']>} Its runs that a push started */
  at: commit => runsAt(client, commit),
  /** @param {StepRun} item - Finished run
   * @returns {ReturnType<StepHost['jobs']>} Its jobs with a verdict */
  async jobs({ id }) {
    const rows = await part(`Jobs of run ${id}`, () =>
      pages(
        // Read once for each finished run.
        keepingNothing(client),
        `/actions/runs/${id}/jobs?per_page=100`,
        jobs,
        page => page.jobs
      )
    );
    return rows
      .filter(j => failed(j) || j.conclusion === 'success')
      .map(j => ({
        id: j.id,
        name: client.clean(j.name),
        failing: j.conclusion !== 'success',
        ran: Boolean(j.steps?.length),
        result: resultOf(j),
        start: j.started_at,
        end: j.completed_at,
      }));
  },
  /** The name of a run can hold its branch, a commit title or a person.
   * @param {StepRun} item - Finished run
   * @returns {Promise<string>} The name of its workflow */
  async workflow({ workflowId }) {
    const { name } = await part('Workflow', () =>
      client.get(`/actions/workflows/${workflowId}`, workflow)
    );
    return client.clean(name);
  },
  /** A workflow can print the same words, but not in a job that never ran.
   * @param {{id:number,ran:boolean}} failure - Failed job
   * @returns {Promise<Cause>} What GitHub itself says about it */
  async cause({ id, ran }) {
    const rows = await part('Annotations', () =>
      client.get(
        `/check-runs/${id}/annotations?per_page=100`,
        annotations,
        true
      )
    );
    const said = new Set(rows.map(row => row.message));
    if (said.has('billing') && !ran) {
      return 'billing';
    }
    return said.has('runner') ? 'runner' : 'unknown';
  },
  /** Seen from the branch, a commit on it adds no files to the answer.
   * @param {string} name - Watched branch
   * @param {string} commit - Head of a run
   * @returns {Promise<boolean>} Whether the branch still has it */
  async contains(name, commit) {
    const path = `/compare/${encodeURIComponent(name)}...${commit}?per_page=1`;
    const { status } = await part(`Commit ${commit.slice(0, 7)}`, () =>
      client.get(path, comparison, true)
    );
    return status === 'behind' || status === 'identical';
  },
});
