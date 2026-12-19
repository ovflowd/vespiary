import { z } from 'zod';

import { connect } from './client.mjs';

/** @import {Context,Run,Failure,Result,State,CiHost} from './types.d.ts' */
/** @typedef {Awaited<ReturnType<typeof connect>>} Client */

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const branch = z
  .string()
  .max(200)
  .regex(/^(?!-)(?!.*\.\.)[\w./-]+$/);
const timestamp = z.iso
  .datetime()
  .nullish()
  .transform(t => (t ? Date.parse(t) : null));
const detail = z.object({
  name: z.string().max(1024),
  conclusion: z.string().nullish(),
  started_at: timestamp,
  completed_at: timestamp,
});
const job = detail.extend({
  id: z.int().positive(),
  steps: z.array(detail).nullish(),
});
const run = detail.extend({
  id: z.int().positive(),
  status: z.string(),
  head_sha: sha,
  run_started_at: timestamp,
  updated_at: timestamp,
  created_at: timestamp,
});
const workflows = z.object({
  workflow_runs: z.array(run),
  total_count: z.int().optional(),
});
const checks = z.object({
  check_runs: z.array(run),
  total_count: z.int().optional(),
});
const jobs = z.object({ jobs: z.array(job), total_count: z.int().optional() });
const repository = z.object({ default_branch: branch });
const head = z.object({ commit: z.object({ sha }) });
const success = new Set(['neutral', 'skipped', 'success']);

/** @param {z.infer<typeof run>} item - Check or workflow
 * @returns {State} Normalized state */
export function stateOf(item) {
  if (item.status === 'in_progress') {
    return 'running';
  }
  if (item.status !== 'completed') {
    return 'queued';
  }
  if (item.conclusion === 'cancelled') {
    return 'cancelled';
  }
  return success.has(item.conclusion ?? '') ? 'passing' : 'failing';
}

/** @param {z.infer<typeof detail>} item - Step or job */
const failed = item =>
  item.conclusion &&
  item.conclusion !== 'cancelled' &&
  !success.has(item.conclusion);

/** @param {Client} client - GitHub
 * @param {number} id - Run
 * @returns {Promise<Failure[]>} Failed jobs */
async function failures(client, id) {
  const rows = await pages(
    client,
    `/actions/runs/${id}/jobs?per_page=100`,
    jobs,
    page => page.jobs
  );
  return rows.filter(failed).map(j => ({
    id: j.id,
    name: client.clean(j.name),
    steps: (j.steps ?? []).filter(failed).map(s => ({
      name: client.clean(s.name),
      start: s.started_at,
      end: s.completed_at,
    })),
  }));
}

/** Construct GitHub links locally so host fields cannot supply a redirect.
 * @param {Client} client - Project
 * @param {z.infer<typeof run>} item - Host record
 * @param {Run['kind']} kind - Run type
 * @returns {Run} Public fields */
function normalize(client, item, kind) {
  const state = stateOf(item);
  return {
    id: item.id,
    kind,
    state,
    name: client.clean(item.name),
    url: `https://github.com/${client.path}${
      kind === 'workflow' ? '/actions/runs/' : '/runs/'
    }${item.id}`,
    start: item.run_started_at ?? item.started_at ?? item.created_at,
    end:
      item.status === 'completed'
        ? (item.completed_at ?? item.updated_at)
        : null,
    failures: [],
  };
}

/** @param {string} commit - Exact SHA
 * @param {Run[]} runs - Selected checks and workflows
 * @returns {Result} Aggregate */
export function aggregate(commit, runs) {
  const order = ['running', 'queued', 'failing', 'cancelled', 'passing'];
  const primary = order
    .map(state => runs.find(r => r.state === state))
    .find(Boolean);
  const names = runs
    .filter(r => r.state === 'failing')
    .flatMap(r => (r.failures.length ? r.failures.map(j => j.name) : [r.name]));
  return {
    sha: commit,
    state: primary?.state ?? 'none',
    url: primary?.url,
    failures: [...new Set(names)],
    runs,
  };
}

/**
 * Never infer a pass from a partial response.
 * @template {{total_count?:number}} T
 * @template U
 * @param {Client} client - Project
 * @param {string} endpoint - First page
 * @param {z.ZodType<T>} schema - List response
 * @param {(data:T)=>U[]} items - Extract the collection
 * @returns {Promise<U[]>} All rows
 */
async function pages(client, endpoint, schema, items) {
  const rows = [];
  for (let n = 1; n <= 10; n++) {
    const url = n === 1 ? endpoint : `${endpoint}&page=${n}`;
    const data = await client.get(url, schema);
    rows.push(...items(data));
    if (rows.length >= (data.total_count ?? rows.length)) {
      return rows;
    }
  }
  throw new Error('Incomplete CI response');
}

/** @param {Client} client - GitHub
 * @param {string} commit - Observed head
 * @param {string[]} names - Exact workflow names */
async function result(client, commit, names) {
  const actions = await pages(
    client,
    `/actions/runs?head_sha=${commit}&per_page=100`,
    workflows,
    page => page.workflow_runs
  );
  const checkPage = await pages(
    client,
    `/commits/${commit}/check-runs?per_page=100`,
    checks,
    page => page.check_runs
  );
  const runs = [];
  for (const item of actions) {
    if (
      item.head_sha !== commit ||
      (names.length && !names.includes(item.name))
    ) {
      continue;
    }
    const r = normalize(client, item, 'workflow');
    if (r.state === 'failing') {
      r.failures = await failures(client, r.id);
    }
    runs.push(r);
  }
  // A check name alone cannot establish membership of an opted-in workflow.
  if (!names.length) {
    for (const item of checkPage) {
      if (item.head_sha === commit) {
        runs.push(normalize(client, item, 'check'));
      }
    }
  }
  return aggregate(commit, runs);
}

/** @param {Context} ctx - Daemon
 * @param {import('#services/types.d.ts').Project} project - Saved remote
 * @returns {Promise<CiHost>} Read-only CI adapter */
export async function github(ctx, project) {
  const client = await connect(ctx, project);
  return {
    /** @param {string|null} configured - Project default */
    async head(configured) {
      let name = configured;
      if (!name) {
        const repo = await client.get('', repository);
        name = repo.default_branch;
      }
      const response = await client.get(
        `/branches/${encodeURIComponent(name)}`,
        head
      );
      return { branch: name, sha: response.commit.sha };
    },
    /** @param commit - Pinned SHA
     * @param names - Workflow selection */
    result: (commit, names) => result(client, commit, names),
    /** @param name - Resolved default branch
     * @param names - Workflow selection */
    async history(name, names) {
      const page = await client.get(
        `/actions/runs?branch=${encodeURIComponent(name)}&per_page=100`,
        workflows
      );
      return page.workflow_runs
        .filter(item => !names.length || names.includes(item.name))
        .slice(0, 10)
        .map(item => ({
          ...normalize(client, item, 'workflow'),
          sha: item.head_sha,
        }));
    },
    log: client.log,
    diff: client.diff,
  };
}
