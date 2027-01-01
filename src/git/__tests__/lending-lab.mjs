/** @import { Project, QueueService, JobsService, TokenRole } from '#services/types.d.ts' */
/** @import { ModuleContext } from '../../types.d.ts' */
/** @import { Entry } from '../queue/types.d.ts' */
/** @import { QueueHooks } from '../queue/__tests__/types.d.ts' */
/** @import { SignResult } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { realpath } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';

import {
  ensureSigningKey,
  signerGitConfig,
  writeSignProgram,
} from '#security/signer-setup.mjs';
import { serveSigner } from '#security/signer.mjs';
import { socketDirectory } from '#test/temp.mjs';

import { lab, submitAll } from '../queue/__tests__/queue-lab.mjs';
import { LENDING } from '../queue/candidate-jobs.mjs';
import { processProject } from '../queue/processor.mjs';
import { readLane } from '../queue/state.mjs';
import { signForJob } from '../signing.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { Lending } from '../queue/types.d.ts' */
/** @import { Job } from '#services/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */

export const SATELLITE = 'satellite';
const checks = [['npm', 'test']];

/** A primary whose signer holds the project's key, and a satellite whose
 * commits reach that signer only through `signForJob`, as its executor's own
 * commit does over the API.
 * @param {TestServices} t - Scratch home of the primary
 * @param {TestContext} test - Closes the sockets
 * @param {object} policy - Queue settings
 * @param {string} [userName] - Who the project's profile commits as
 * @returns {Promise<{ repo: { t: TestServices; p: Project; ctx: ModuleContext; run: (...args: string[]) => Promise<string>; work: (...args: string[]) => Promise<string>; commit: (name: string, files: Record<string, string>) => Promise<string>; submit: (baseCommit: string, parentId?: string) => Promise<{ id: string; head: string; }>; review: ({ id, head }: { id: string; head: string; }, verdict?: string) => Promise<void>; publish: (name: string) => Promise<string>; drain: (id: string, replies?: { answers?: string[][]; verdict?: string; authorize?: () => Promise<void>; }) => Promise<{ entry: Entry; reviews: number; }>; serve: (reply?: (job: Job) => Promise<string | undefined>, hold?: (job: Job) => boolean) => Promise<void>; release: () => Promise<void>; hooks: QueueHooks; queue: QueueService; source: string; root: string; history: () => Promise<string>; jobs: JobsService; }; seen: { job?: Job & { leaseToken: string; }; refused: string[]; built: string[][]; old?: boolean; lost?: boolean; }; own: [string, string][]; lentRows: () => Promise<Record<string, any>[]>; socket: string; access: { id: string; token: string; role: TokenRole; label: string; expiresAt: number | null; }; }>}
 */
export async function cluster(t, test, policy, userName = 'Author') {
  const { home } = t.paths;
  const key = await ensureSigningKey({
    keyDir: join(home, 'keys'),
    comment: 'primary',
  });
  // The signing program runs in a Git jail without /proc. Both sockets
  // need short paths that can be bound at their real names inside the jail.
  const sockets = await socketDirectory('s-', 'sign.sock');
  const socket = join(sockets.path, 'sign.sock');
  const signer = await serveSigner({ socket, keyFile: key.keyFile });
  /** `old` is a node from before 0.3.0-rc.7, which proves no lease. With
   * `lost`, the answer of the signer never reaches the other node.
   * @type {{job?:Job & {leaseToken:string},refused:string[],built:string[][],old?:boolean,lost?:boolean}} */
  const seen = { refused: [], built: [] };
  const relay = createServer({ allowHalfOpen: true }, client => {
    /** @type {Buffer[]} */
    const chunks = [];
    client.on('data', chunk => chunks.push(/** @type {Buffer} */ (chunk)));
    client.on('end', async () => {
      try {
        const { id: jobId, leaseToken: held } = /** @type {any} */ (seen.job);
        const leaseToken = seen.old ? undefined : held;
        const signed = await signForJob(
          { services: t.services, clock: t.clock },
          { jobId, leaseToken, format: 'ssh', data: Buffer.concat(chunks) }
        );
        client.end(seen.lost ? '' : signed.signature);
      } catch (error) {
        seen.refused.push(/** @type {Error} */ (error).message);
        client.end();
      }
    });
  });
  const lent = join(sockets.path, 'lent.sock');
  relay.listen(lent);
  await once(relay, 'listening');
  test.after(async () => {
    relay.close();
    await signer.close();
    await sockets.remove();
  });
  /** @param {string} name - Program file
   * @param {string} to - Socket it signs through
   * @returns {Promise<[string, string][]>}
   */
  const signing = async (name, to) => {
    const canonical = await realpath(to);
    assert.equal(to, canonical, 'the Git jail needs a canonical socket path');
    const program = await writeSignProgram({
      path: join(home, name),
      socket: to,
    });

    return signerGitConfig({ program, signingKey: `key::${key.publicKey}` });
  };
  const own = await signing('sign-own', socket);
  const borrowed = await signing('sign-lent', lent);
  // The fixture commits as this person, on every node.
  await t.services.git.createProfile({
    name: 'bot',
    userName,
    userEmail: 'author@example.org',
    signing: 'signer',
    signerSocket: socket,
    publicKey: key.publicKey,
    isDefault: true,
  });
  for (const [id, role] of [
    [t.nodeId, 'standalone'],
    [SATELLITE, 'satellite'],
  ]) {
    await t.services.nodes.register({
      id,
      name: id,
      role: /** @type {'satellite'} */ (role),
      version: '1',
    });
  }
  // What the other node joined the cluster with.
  const access = await t.services.tokens.create({
    label: SATELLITE,
    role: 'node',
    scope: `node:${SATELLITE}`,
  });
  const repo = await lab(t, { requireSignature: true, checks, ...policy });
  repo.hooks.nodes = [SATELLITE, t.nodeId];
  repo.hooks.satellites = [SATELLITE];
  repo.hooks.signing = job => {
    seen.job = job;
    if (job.metadata.mergeHead) {
      seen.built.push([job.title.split(' ')[0], String(job.leaseNode)]);
    }
    return job.leaseNode === SATELLITE ? borrowed : own;
  };
  /** @returns {Promise<Record<string,any>[]>} What this node signed for others */
  const lentRows = async () => {
    const rows = await t.services.audit.list({ action: 'git.sign' });

    return rows.map(row => /** @type {Record<string,any>} */ (row.data));
  };

  return { repo, seen, own, lentRows, socket, access };
}

/** @param {Awaited<ReturnType<typeof lab>>} repo - Fixture
 * @returns {Promise<string[]>} The commits the target got, oldest first */
export async function landed({ run }) {
  const out = await run('rev-list', '--reverse', '--first-parent', 'main');

  return out.split('\n');
}

/** A candidate job that the satellite holds and has not committed yet.
 * @param {TestServices} t - Scratch home of the primary
 * @param {TestContext} test - Closes the sockets
 * @param {object} [policy] - Queue settings
 * @param {boolean} [two] - A change of two commits instead of one
 * @returns {Promise<{ id: string; jobId: string; leaseToken: string; lending: Lending; payload: (change?: Partial<ReturnType<(index: number, below?: string) => { tree: string; parents: string[]; author: string; committer: string; extra: string; message: string; }>>, index?: number, below?: string) => Buffer<ArrayBuffer>; sign: (data: Buffer, token?: string) => Promise<SignResult>; repo: { t: TestServices; p: Project; ctx: ModuleContext; run: (...args: string[]) => Promise<string>; work: (...args: string[]) => Promise<string>; commit: (name: string, files: Record<string, string>) => Promise<string>; submit: (baseCommit: string, parentId?: string) => Promise<{ id: string; head: string; }>; review: ({ id, head }: { id: string; head: string; }, verdict?: string) => Promise<void>; publish: (name: string) => Promise<string>; drain: (id: string, replies?: { answers?: string[][]; verdict?: string; authorize?: () => Promise<void>; }) => Promise<{ entry: Entry; reviews: number; }>; serve: (reply?: (job: Job) => Promise<string | undefined>, hold?: (job: Job) => boolean) => Promise<void>; release: () => Promise<void>; hooks: QueueHooks; queue: QueueService; source: string; root: string; history: () => Promise<string>; jobs: JobsService; }; seen: { job?: Job & { leaseToken: string; }; refused: string[]; built: string[][]; old?: boolean; lost?: boolean; }; own: [string, string][]; lentRows: () => Promise<Record<string, any>[]>; socket: string; access: { id: string; token: string; role: TokenRole; label: string; expiresAt: number | null; }; }>}
 */
export async function leased(t, test, policy = {}, two = false) {
  const made = await cluster(t, test, policy);
  const { repo } = made;
  let id;
  if (two) {
    const { commit, work, submit, review, run } = repo;
    const start = await run('rev-parse', 'main');
    await work('switch', '-qC', 'two', start);
    await commit('first\n\nWhy it is needed.', { one: 'one\n' });
    await commit('second', { two: 'two\n' });
    const item = await submit(start);
    await review(item);
    ({ id } = item);
  } else {
    ({ a: id } = await submitAll(repo, ['a']));
  }
  await processProject(repo.ctx, repo.p);
  const job = await t.services.queue.lease({
    nodeId: SATELLITE,
    noFileProjects: true,
  });
  assert.match(String(job?.title), /^Integrate/);
  const { id: jobId, leaseToken } = /** @type {NonNullable<typeof job>} */ (
    job
  );
  /** @type {Lending} */
  const lending = await t.services.kv.get(LENDING, jobId);
  const profile = 'Author <author@example.org> 1700000000 +0000';
  /** The planned commit, as the executor would make it.
   * @param {number} index - Which commit of the plan
   * @param {string} [below] - The signed commit under a later one
   * @returns {{ tree: string; parents: string[]; author: string; committer: string; extra: string; message: string; }}
   */
  const good = (index, below) => {
    const planned = lending.commits[index];

    return {
      tree: planned.tree,
      parents: below ? [below] : lending.first,
      author: planned.author ?? profile,
      committer: profile,
      extra: '',
      message: planned.message ?? `${lending.title}\n\nVespiary-Job: ${jobId}`,
    };
  };
  /** @param {Partial<ReturnType<typeof good>>} [change] - What differs from the planned commit
   * @param {number} [index] - Which commit of the plan
   * @param {string} [below] - The signed commit under a later one
   * @returns {Buffer<ArrayBuffer>}
   */
  const payload = (change = {}, index = 0, below = undefined) => {
    const c = { ...good(index, below), ...change };
    const parents = c.parents.map(parent => `parent ${parent}\n`).join('');

    return Buffer.from(
      `tree ${c.tree}\n${parents}author ${c.author}\ncommitter ${c.committer}\n${c.extra}\n${c.message}`,
      'latin1'
    );
  };
  /** @param {Buffer} data - Payload
   * @param {string} [token] - Lease token of the request
   * @returns {Promise<SignResult>}
   */
  const sign = (data, token = leaseToken) =>
    signForJob(
      { services: t.services, clock: t.clock },
      { jobId, leaseToken: token, format: 'ssh', data }
    );

  return { ...made, id, jobId, leaseToken, lending, payload, sign };
}

/** A satellite wrote and reviewed the repair, so no standing approval covers
 * it. Works the queue until it asks a person.
 * @param {Awaited<ReturnType<typeof cluster>>['repo']} repo - Fixture
 * @param {string} id - Queued entry
 * @param {string[]} answer - Resolved text of the conflict
 * @returns {Promise<Entry>} The waiting entry */
export const untilAsked = async (repo, id, answer) => {
  const answers = [answer];
  for (let i = 0; i < 40; i++) {
    await processProject(repo.ctx, repo.p);
    const lane = await readLane(repo.ctx, repo.p);
    const entry = lane.entries.find(item => item.id === id);
    if (entry?.reason?.includes('A satellite took part')) {
      return entry;
    }
    await repo.serve(async job => {
      if (job.title.startsWith('Lightweight review')) {
        return 'APPROVED';
      }
      return job.metadata.hunkOnly
        ? JSON.stringify(answers.shift() ?? [])
        : undefined;
    });
  }
  return assert.fail('The queue never asked for a person');
};
