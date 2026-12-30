/** @import { FetchLike } from '#git/types.d.ts' */

/** @typedef {{name:string,conclusion?:string,ran?:boolean,notes?:string[],unread?:boolean,log?:string,start?:string,took?:number,cut?:boolean}} FakeJob `took` is in seconds, and a job that was `cut` has no failed step */
/** @typedef {{
 *   id:number, name:string, sha:string, branch?:string, status?:string,
 *   conclusion?:string, title?:string, event?:string, attempt?:number, from?:number|null, created?:string,
 *   jobs?:FakeJob[],
 * }} FakeRun `name` is the workflow's, `title` what its `run-name` makes of it */

const REPOSITORY = 1;
const STARTED = '2026-01-01T10:00:00Z';

/** GitHub's own words, as read from real annotations. */
export const BILLING =
  "The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings";
export const LOST_RUNNER =
  'The self-hosted runner lost communication with the server. Verify the machine is running and has a healthy network connection.';

/** @param {string} name - Job
 * @returns {FakeJob} One GitHub refused to start for an unpaid bill */
export const unpaid = name => ({
  name,
  conclusion: 'failure',
  ran: false,
  notes: [BILLING],
});

/** @param {string} name - Workflow
 * @returns {number} An id of its own */
const workflowId = name =>
  Number.parseInt(Buffer.from(name).toString('hex').slice(0, 12), 16);
/** @param {FakeRun} run
 * @returns {object} */
const runRow = run => ({
  id: run.id,
  name: run.title ?? run.name,
  workflow_id: workflowId(run.name),
  path: `.github/workflows/${run.name.toLowerCase()}.yml`,
  head_sha: run.sha,
  status: run.status ?? 'completed',
  conclusion: run.status ? null : (run.conclusion ?? 'success'),
  run_attempt: run.attempt ?? 1,
  event: run.event ?? 'push',
  repository: { id: REPOSITORY },
  head_repository: run.from === null ? null : { id: run.from ?? REPOSITORY },
  run_started_at: STARTED,
  created_at: run.created,
});
/** @param {FakeRun} run
 * @returns {object[]} */
const jobRows = run =>
  (run.jobs ?? []).map((job, i) => ({
    id: run.id * 100 + i,
    name: job.name,
    conclusion: job.conclusion ?? 'success',
    started_at: job.start ?? STARTED,
    completed_at: new Date(
      Date.parse(job.start ?? STARTED) + (job.took ?? 60) * 1000
    ).toISOString(),
    steps:
      job.ran === false
        ? []
        : [
            {
              name: 'Test',
              conclusion: job.cut ? null : (job.conclusion ?? 'success'),
            },
          ],
  }));

/**
 * GitHub with the workflow runs of several branches.
 * @returns {{state:{tips:Record<string,string>,runs:FakeRun[],gone:Set<string>,broken:Record<string,number|'secondary'|undefined>,room:number,asked:string[]},fetch:FetchLike}}
 * What it holds, which commits left their branch, the parts that fail with a
 * status, how many requests are left, and every part it was asked for
 */
export function fakeActions() {
  const state = {
    tips: /** @type {Record<string,string>} */ ({}),
    runs: /** @type {FakeRun[]} */ ([]),
    gone: new Set(/** @type {string[]} */ ([])),
    broken: /** @type {Record<string,number|'secondary'|undefined>} */ ({}),
    room: Infinity,
    asked: /** @type {string[]} */ ([]),
  };
  /** @type {[string,RegExp,(found:string[])=>unknown][]} */
  const parts = [
    [
      'tip',
      /\/branches\/([^/?]+)$/,
      ([b]) => ({ commit: { sha: state.tips[b] } }),
    ],
    [
      'list',
      /\/actions\/runs\?branch=([^&]+)/,
      ([branch]) => ({
        workflow_runs: state.runs
          .filter(run => (run.branch ?? 'main') === branch)
          .toSorted((x, y) => y.id - x.id)
          .slice(0, 100)
          .map(runRow),
      }),
    ],
    [
      'runs',
      /\/actions\/runs\?head_sha=(\w+)/,
      ([sha]) => ({
        workflow_runs: state.runs.filter(run => run.sha === sha).map(runRow),
      }),
    ],
    ['checks', /\/commits\/\w+\/check-runs/, () => ({ check_runs: [] })],
    [
      'jobs',
      /\/actions\/runs\/(\d+)\/jobs/,
      ([id]) => ({
        jobs: state.runs.filter(run => run.id === Number(id)).flatMap(jobRows),
      }),
    ],
    [
      'name',
      /\/actions\/workflows\/(\d+)$/,
      ([id]) => ({
        name: state.runs.find(run => workflowId(run.name) === Number(id))?.name,
      }),
    ],
    [
      'notes',
      /\/check-runs\/(\d+)\/annotations/,
      ([id]) => {
        const run = state.runs.find(r => r.id === Math.floor(Number(id) / 100));
        const job = run?.jobs?.[Number(id) % 100];
        if (job?.unread) {
          return new Response(null, { status: 503 });
        }
        return (job?.notes ?? []).map(message => ({
          path: '.github',
          message,
        }));
      },
    ],
    [
      'log',
      /\/actions\/jobs\/(\d+)\/logs$/,
      ([id]) => {
        const run = state.runs.find(r => r.id === Math.floor(Number(id) / 100));
        const log = run?.jobs?.[Number(id) % 100]?.log;
        return new Response(log, { status: log === undefined ? 404 : 200 });
      },
    ],
    [
      'compare',
      /\/compare\/[^/?]+\.\.\.(\w+)/,
      ([sha]) => ({
        status: state.gone.has(sha) ? 'diverged' : 'behind',
        files: [{ filename: 'src/a.mjs', patch: `+${sha}` }],
      }),
    ],
  ];
  /** @type {FetchLike} */
  const fetch = async url => {
    for (const [part, pattern, answer] of parts) {
      const found = pattern.exec(url);
      if (found) {
        state.asked.push(part);
        const status = state.room-- > 0 ? state.broken[part] : 429;
        if (status === 'secondary') {
          const message = 'You have exceeded a secondary rate limit.';
          return Response.json({ message }, { status: 403 });
        }
        if (status) {
          return new Response(null, { status });
        }
        const body = answer(found.slice(1).map(decodeURIComponent));
        return body instanceof Response ? body : Response.json(body);
      }
    }
    throw new Error(`unexpected request: ${url}`);
  };
  return { state, fetch };
}
