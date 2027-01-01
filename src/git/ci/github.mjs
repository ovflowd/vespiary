import { z } from 'zod';

import { recordPage } from '../github-pages.mjs';
import { connect, Limited, MissingAccess, reasonOf } from './client.mjs';

/** @import { Project } from '#services/types.d.ts' */
/** @import {Context,Gap,Run,Failure,Result,State,CiHost} from './types.d.ts' */
/** @typedef {Awaited<ReturnType<typeof connect>>} Client */
/** @typedef {z.infer<typeof run>} HostRun */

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
const origin = z.object({ id: z.int() }).nullish();
const run = detail.extend({
  id: z.int().positive(),
  run_attempt: z.int().nullish(),
  event: z.string().nullish(),
  workflow_id: z.int().nullish(),
  path: z.string().nullish(),
  repository: origin,
  head_repository: origin,
  status: z.string(),
  head_sha: sha,
  run_started_at: timestamp,
  updated_at: timestamp,
  created_at: timestamp,
});
export const workflows = z.object({
  workflow_runs: z.array(run),
  total_count: z.int().optional(),
});
const checks = z.object({
  check_runs: z.array(run),
  total_count: z.int().optional(),
});
export const jobs = z.object({
  jobs: z.array(job),
  total_count: z.int().optional(),
});
const repository = z.object({ default_branch: branch });
const head = z.object({ commit: z.object({ sha }) });
const idle = new Set(['neutral', 'skipped']);
const success = new Set([...idle, 'success']);

/** One failed read, with what it was for. */
export class Unread extends Error {
  /** @param {string} what - Part of the result
   * @param {unknown} cause - Why it is missing */
  constructor(what, cause) {
    super(`${what}: ${reasonOf(cause).replace(/[\s.]+$/, '')}.`, { cause });
    this.denied = cause instanceof MissingAccess;
  }
}

/** A rate limit pauses the whole account, so it is no matter of one part.
 * @template T
 * @param {string} what - Part of the result
 * @param {() => Promise<T>} read - Request
 * @returns {Promise<T>} Its answer */
export async function part(what, read) {
  try {
    const answer = await read();
    return answer;
  } catch (error) {
    throw error instanceof Limited ? error : new Unread(what, error);
  }
}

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

/**
 * @param {z.infer<typeof detail>} item - Step or job
 * @returns {boolean | '' | null | undefined}
 * A truthy result for a completed check that counts as a failure.
 */
export const failed = item =>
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
export function normalize(client, item, kind) {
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
    ...(idle.has(item.conclusion ?? '') && { skipped: true }),
    ...(item.workflow_id && { workflowId: item.workflow_id }),
  };
}

/** What is still true when a part of the result is missing. */
const certain = new Set(['running', 'queued', 'failing']);
/** @param {Unread[]} missing - Parts GitHub did not give
 * @returns {Gap|undefined} What to tell people */
function gapOf(missing) {
  if (!missing.length) {
    return;
  }
  const reasons = missing.map(error => error.message).join(' ');
  return {
    denied: missing.every(error => error.denied),
    text: `Could not read all of CI from GitHub. ${reasons}`,
  };
}

/** Never infer a pass from a partial response.
 * @param {string} commit - Exact SHA
 * @param {Run[]} runs - Selected checks and workflows
 * @param {Unread[]} [missing] - Parts GitHub did not give
 * @returns {Result} Aggregate */
export function aggregate(commit, runs, missing = []) {
  const order = ['running', 'queued', 'failing', 'cancelled', 'passing'];
  const primary = order
    .map(state => runs.find(r => r.state === state))
    .find(Boolean);
  const names = runs
    .filter(r => r.state === 'failing')
    .flatMap(r => (r.failures.length ? r.failures.map(j => j.name) : [r.name]));
  const state = primary?.state ?? 'none';
  const gap = gapOf(missing);
  return {
    sha: commit,
    state: gap && !certain.has(state) ? 'unknown' : state,
    url: primary?.url,
    failures: [...new Set(names)],
    runs,
    ...(gap && { gap }),
  };
}

/**
 * Refuse a list GitHub did not give in full.
 * @template {{total_count?:number}} T
 * @template {{id:number}} U
 * @param {Client} client - Project
 * @param {string} endpoint - First page
 * @param {z.ZodType<T>} schema - List response
 * @param {(data:T)=>U[]} items - Extract the collection
 * @returns {Promise<U[]>} All rows
 */
export async function pages(client, endpoint, schema, items) {
  const rows = [];
  const seen = new Set();
  for (let n = 1; n <= 10; n++) {
    const url = n === 1 ? endpoint : `${endpoint}&page=${n}`;
    const data = await client.get(url, schema);
    const batch = items(data);
    if (
      !recordPage(
        seen,
        batch.map(item => item.id)
      )
    ) {
      throw new Error('GitHub returned duplicate results');
    }
    rows.push(...batch);
    if (rows.length >= (data.total_count ?? rows.length)) {
      return rows;
    }
  }
  throw new Error('more than ten pages');
}

/** @param {Client} client - GitHub
 * @param {string} commit - Observed head
 * @returns {Promise<{ name: string; started_at: number | null; completed_at: number | null; id: number; status: string; head_sha: string; run_started_at: number | null; updated_at: number | null; created_at: number | null; conclusion?: string | null | undefined; }[]>}
 * The bounded workflow run set for this exact commit.
 */
const workflowRuns = (client, commit) =>
  pages(
    client,
    `/actions/runs?head_sha=${commit}&per_page=100`,
    workflows,
    page => page.workflow_runs
  );

/** @param {Client} client - GitHub
 * @param {string} commit - Observed head
 * @returns {Promise<{ name: string; started_at: number | null; completed_at: number | null; id: number; status: string; head_sha: string; run_started_at: number | null; updated_at: number | null; created_at: number | null; conclusion?: string | null | undefined; }[]>}
 * The bounded check run set for this exact commit.
 */
const checkRuns = (client, commit) =>
  pages(
    client,
    `/commits/${commit}/check-runs?per_page=100`,
    checks,
    page => page.check_runs
  );

/** Read each part on its own, so one that fails leaves the others.
 * @param {Client} client - GitHub
 * @param {string} commit - Observed head
 * @param {string[]} names - Exact workflow names
 * @returns {Promise<Result>}
 * The aggregate, with missing sources recorded separately.
 */
async function result(client, commit, names) {
  /** @type {Unread[]} */
  const missing = [];
  /** @template T
   * @param {string} what - Part of the result
   * @param {() => Promise<T[]>} read - Request
   * @returns {Promise<T[]>} Its rows, or none */
  const attempt = async (what, read) => {
    let rows;
    try {
      rows = await part(what, read);
    } catch (error) {
      if (!(error instanceof Unread)) {
        throw error;
      }
      missing.push(error);
    }
    return rows ?? [];
  };
  const actions = await attempt('Workflow runs', () =>
    workflowRuns(client, commit)
  );
  // A check name alone cannot establish membership of an opted-in workflow.
  /** @type {z.infer<typeof run>[]} */
  let checkPage = [];
  if (!names.length) {
    checkPage = await attempt('Check runs', () => checkRuns(client, commit));
  }
  if (missing.length === (names.length ? 1 : 2)) {
    throw missing[0];
  }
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
      r.failures = await attempt(`Jobs of ${r.name}`, () =>
        failures(client, r.id)
      );
    }
    runs.push(r);
  }
  for (const item of checkPage) {
    if (item.head_sha === commit) {
      runs.push(normalize(client, item, 'check'));
    }
  }
  return aggregate(commit, runs, missing);
}

/** @param {Context} ctx - Daemon
 * @param {Project} project - Saved remote
 * @returns {Promise<CiHost>} Read-only CI adapter */
export async function github(ctx, project) {
  const client = await part('Git account', () => connect(ctx, project));
  /** @type {Map<string,Promise<z.infer<typeof workflows>>>} */
  const lists = new Map();
  /** The page and the red steps read the same list, so it is asked for once.
   * @param {string} name - Branch
   * @param {string[]} names - Workflow selection
   * @returns {Promise<z.infer<typeof run>[]>} Its newest hundred runs */
  const recent = async (name, names) => {
    const path = `/actions/runs?branch=${encodeURIComponent(name)}&per_page=100`;
    const list =
      lists.get(name) ??
      part(`Recent runs of ${name}`, () => client.get(path, workflows));
    lists.set(name, list);
    const page = await list;
    return page.workflow_runs.filter(
      item => !names.length || names.includes(item.name)
    );
  };
  return {
    /**
     * @param {string|null} configured - Project default
     * @returns {Promise<{ branch: string; sha: string; }>}
     * The requested branch and its current commit ID.
     */
    async head(configured) {
      let name = configured;
      if (!name) {
        const repo = await part('Repository', () => client.get('', repository));
        name = repo.default_branch;
      }
      const path = `/branches/${encodeURIComponent(name)}`;
      const { commit } = await part(`Branch ${name}`, () =>
        client.get(path, head)
      );
      return { branch: name, sha: commit.sha };
    },
    /** @param {string} commit - Pinned SHA
     * @param {string[]} names - Workflow selection
     * @returns {Promise<Result>}
     * The aggregate for the requested commit and check selection.
     */
    result: (commit, names) => result(client, commit, names),
    /** @param {string} name - Resolved default branch
     * @param {string[]} names - Workflow selection
     * @returns {Promise<{ sha: string; id: number; kind: 'workflow' | 'check'; name: string; url: string; start: number | null; end: number | null; state: State; failures: Failure[]; skipped?: boolean; }[]>}
     * Up to ten recent workflow runs matching the selected names.
     */
    async history(name, names) {
      const runs = await recent(name, names);
      return runs.slice(0, 10).map(item => ({
        ...normalize(client, item, 'workflow'),
        sha: item.head_sha,
      }));
    },
    client,
    recent,
    /** @param {number} id - Run
     * @returns {Promise<Failure[]>} Its failed jobs */
    failures: id => failures(client, id),
    log: client.log,
    diff: client.diff,
  };
}
