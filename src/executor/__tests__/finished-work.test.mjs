/** @import { Job, FailureKind } from '#services/models.d.ts' */
/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { ReplayReport } from '../conflict-hunks.mjs' */
/** @import { ExecutorHarness } from '#test/types.d.ts' */
/** @import { SignerServer, SigningKey } from '#security/types.d.ts' */

import assert from 'node:assert/strict';
import { renameSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { it } from 'node:test';

import { pathExists } from '#core/file-entry.mjs';
import { transient } from '#git/queue/retry.mjs';
import { ensureSigningKey } from '#security/signer-setup.mjs';
import { serveSigner } from '#security/signer.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} from '#test/executor.mjs';
import { socketPath } from '#test/socket.mjs';
import { waitUntil } from '#test/wait.mjs';

import { finish } from '../finish.mjs';
import { pushJob } from '../push-job.mjs';
import { createRuntime } from '../runtime.mjs';
import { unanswered, uncommittedNotice } from '../unpushed.mjs';
import { exitedJob, queueEdit } from './fixtures/exited-job.mjs';

/** @import {TestContext} from 'node:test' */
/** @import { FinalizeInput, FinalizeResult } from '../types.d.ts' */

const commit = 'a'.repeat(40);
/** The step that pushes through the daemon, as a pattern. */
const PUSH_AGAIN = String.raw`use Push again on the job's page \(CLI: vespiary jobs push\)`;
/**
 * @param {string} next - The step for the cause
 * @returns {RegExp}
 */
const saved = next =>
  new RegExp(`^The work is saved on node \\S+ but not pushed: .+\\. ${next}$`);
const hostAway = saved(`Once the Git host answers, ${PUSH_AGAIN}\\.`);

/**
 * Finish one job whose agent succeeded. The Git login is real, workspaces are
 * stubbed.
 * @param {{expireAt?:'during-run'|'after-refresh',hostDown?:boolean,integration?:boolean,outcome?:Partial<FinalizeResult>}} options - What goes wrong
 * @returns {Promise<{ done: Job; inputs: FinalizeInput[]; alerts: VespiaryEvent[]; events: VespiaryEvent[]; }>}
 */
const scenario = async ({ expireAt, hostDown, integration, outcome }) => {
  await using h = await createExecutorHarness();
  const now = Date.now();
  h.clock.set(now);
  await h.services.git.createAccount({
    label: 'demo',
    host: 'git.example.com',
    hostType: 'gitea',
    method: 'token',
    username: 'demo',
    secret: 'secret',
    isDefault: true,
    expiresAt: now + 60_000,
  });
  await h.services.git.createProfile({
    name: 'default',
    userName: 'Ada',
    userEmail: 'ada@example.com',
    signing: 'none',
    isDefault: true,
  });
  const project = await queueEdit(h, true);
  await h.services.nodes.register({
    id: h.nodeId,
    name: 'lab-1',
    role: 'standalone',
    version: '0.0.0',
  });
  const leased = await h.services.queue.lease({ nodeId: h.nodeId });
  assert.ok(leased);
  if (integration) {
    leased.createdBy = 'merge-queue';
    leased.metadata = { ...leased.metadata, mergeHead: 'c'.repeat(40) };
  }
  const runtime = createRuntime(h.ctx, {}, { release() {} });
  runtime.flags.running = true;
  /** @type {FinalizeInput[]} */
  const inputs = [];
  runtime.workspaces = /** @type {any} */ ({
    repair: async () => [],
    async refreshBase() {
      if (hostDown) {
        throw new Error('could not read from remote');
      }
      if (expireAt === 'after-refresh') {
        h.clock.advance(120_000);
      }
      return null;
    },
    /**
     * @param {FinalizeInput} input - Commit request
     * @returns {Promise<{ replay?: ReplayReport; subjectBody?: string; issueText?: string; branch?: string; landedTip?: string; securityAlert?: boolean; failureKind?: FailureKind; unanswered?: boolean; kept?: string; retryable?: boolean; commit: string | null; commits: number; diffStat?: string; testsOnlyFix?: boolean; committed: boolean; pushed: boolean; error: string | null; }>}
     */
    async finalize(input) {
      inputs.push(input);
      return {
        commit,
        commits: 1,
        committed: true,
        pushed: input.push,
        error: null,
        ...outcome,
      };
    },
  });
  const item = await exitedJob(h, { ...leased, project }, now);
  if (expireAt === 'during-run') {
    h.clock.advance(120_000);
  }
  await finish(runtime, item);
  if (expireAt && outcome?.commits !== 0) {
    const waiting = await h.services.jobs.get(leased.id);
    assert.equal(waiting.state, 'leased');
    assert.equal(waiting.attempts, 0);
    assert.equal(item.waitsForGit, true);
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].push, false);
    assert.equal(inputs[0].pin, true);
    await h.services.git.updateAccount('demo', { secret: 'new-fake-token' });
    h.clock.advance(30_000);
    await finish(runtime, item);
  }
  const done = await h.services.jobs.get(leased.id);
  return {
    done,
    inputs,
    alerts: h.eventsOf('alert'),
    events: h.eventsOf('job.succeeded'),
  };
};

it('pushes finished work while the login works', async () => {
  const { done, inputs } = await scenario({});
  assert.equal(done.state, 'succeeded', done.error ?? '');
  assert.equal(done.metadata.commit, commit);
  assert.equal(done.metadata.pushed, true);
  assert.equal(done.pushError, null);
  assert.equal(inputs[0].account?.kind, 'https');
});

it('records the branch that a push had to use instead', async () => {
  const branch = 'vespiary/j_0000000000000000000001-r1';
  const { done } = await scenario({ outcome: { branch, landedTip: commit } });
  assert.equal(done.metadata.mergeBranch, branch);
  assert.equal(done.metadata.landedTip, commit);
});

for (const expireAt of /** @type {const} */ (['during-run', 'after-refresh'])) {
  it(`waits for a replacement credential and pushes once (expiry ${expireAt})`, async () => {
    const { done, inputs, alerts } = await scenario({ expireAt });
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.equal(done.attempts, 0);
    assert.equal(done.metadata.commit, commit);
    assert.equal(done.metadata.committed, true);
    assert.equal(done.metadata.pushed, true);
    assert.equal(done.pushError, null);
    assert.equal(inputs.length, 2);
    assert.equal(inputs[1].pendingPush?.commit, commit);
    assert.equal(inputs[1].push, true);
    assert.equal(inputs[0].gitUser.name, 'Ada');
    assert.deepEqual(inputs[0].branchRules, []);
    assert.equal(alerts.length, 0);
  });
}

it('commits finished work and explains the missing push when the host is down', async () => {
  const { done, inputs, alerts } = await scenario({ hostDown: true });
  assert.equal(done.state, 'succeeded', done.error ?? '');
  assert.equal(done.attempts, 0);
  assert.equal(done.metadata.commit, commit);
  assert.equal(done.metadata.committed, true);
  assert.equal(done.metadata.pushed, false);
  assert.match(done.pushError ?? '', hostAway);
  const [input, ...others] = inputs;
  assert.equal(others.length, 0);
  assert.equal(input.push, false);
  assert.equal(input.pin, true);
  assert.equal(input.account, null);
  assert.equal(input.gitUser.name, 'Ada');
  assert.deepEqual(input.branchRules, []);
  assert.ok(
    alerts.some(({ data }) =>
      String(data.text).startsWith('The work is saved on node ')
    )
  );
});

for (const [name, error, step] of /** @type {const} */ ([
  [
    'a certificate Git does not trust',
    'git transport failed: certificate not trusted',
    `Add the CA of the Git host to the trust store Git uses on that node \\(docs/git-hosts\\.md\\), then ${PUSH_AGAIN}\\.`,
  ],
  [
    'a login the host refuses',
    'git transport failed: authentication failed',
    `Sign in to the Git host again with an account that may push to this repository, then ${PUSH_AGAIN}\\.`,
  ],
  [
    'a branch that moved on the host',
    'git transport failed: non-fast-forward',
    'The branch on the Git host has commits this work lacks\\. Run the job again on the current branch\\.',
  ],
  [
    'a protected branch',
    'git transport failed: hook declined: GH006: Protected branch update failed.',
    `Read the reason and fix the work in a new job\\. Only if the rule itself is wrong, have whoever set it change it, then ${PUSH_AGAIN}\\.`,
  ],
])) {
  it(`names the node with the work and the step that fits ${name}`, async () => {
    const { done, alerts } = await scenario({
      outcome: { pushed: false, error },
    });
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.equal(done.metadata.pushed, false);
    assert.match(done.pushError ?? '', saved(step));
    assert.ok(done.pushError?.includes(`not pushed: ${error}`));
    const [alert] = alerts.filter(({ data }) => data.kind === 'branch.unsaved');
    // Its title says "Branch not pushed" already, and so does the sentence.
    assert.equal(alert.data.text, done.pushError);
  });
}

it('tells whoever watches the queue why finished work was not pushed', async () => {
  const { done, events } = await scenario({
    outcome: {
      pushed: false,
      error: 'git transport failed: certificate not trusted',
    },
  });
  const [{ data }] = events;
  assert.equal(data.branchNotPushed, true);
  assert.equal(data.pushCause, 'certificate');
  // By the name this node knows it by: a satellite writes the text itself.
  assert.equal(data.savedOn, 'lab-1');
  assert.match(done.pushError ?? '', /^The work is saved on node /);
});

it('keeps a push for later when nobody judged the branch, and not one the host refused', () => {
  for (const [reason, later] of /** @type {const} */ ([
    ['network error: Internal Server Error', true],
    ['certificate not trusted', true],
    ['authentication failed', false],
    ['non-fast-forward', false],
    ['rejected (GH013)', false],
  ])) {
    const error = new Error(`git transport failed: ${reason}`);
    assert.equal(unanswered(error), later, reason);
  }
});

it('says nothing about a push when nothing changed', async () => {
  const { done, alerts, inputs } = await scenario({
    expireAt: 'during-run',
    outcome: { commits: 0, committed: false },
  });
  assert.equal(done.state, 'succeeded', done.error ?? '');
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].push, false);
  assert.equal(alerts.length, 0);
  assert.equal(done.metadata.commits, 0);
  assert.equal(done.pushError, null);
});

it('gives the merge queue the bare reason for an integration that was not pushed', async () => {
  const { done } = await scenario({
    integration: true,
    outcome: { pushed: false, error: 'git transport failed: network error' },
  });
  assert.equal(done.state, 'succeeded', done.error ?? '');
  assert.equal(done.metadata.commit, commit);
  assert.equal(done.metadata.pushed, false);
  assert.equal(done.pushError, 'git transport failed: network error');
});

for (const integration of [false, true]) {
  it(`fails a job without a commit (integration ${integration})`, async () => {
    const outcome = {
      commit: null,
      commits: 0,
      committed: false,
      pushed: false,
      error: 'Signing failed',
    };
    const { done } = await scenario({ integration, outcome });
    assert.equal(done.state, 'failed');
    assert.equal(done.error, 'Signing failed');
    assert.equal(done.metadata.commit, undefined);
  });
}

it('gives an unresolved merge back to the agent', async () => {
  const { done } = await scenario({
    outcome: {
      commit: null,
      commits: 0,
      committed: false,
      pushed: false,
      retryable: true,
      error: 'Check merged files for unresolved conflict markers',
    },
  });
  assert.equal(done.state, 'queued');
  assert.equal(done.attempts, 1);
});

/**
 * An approved change that failed its checks, for an agent to repair.
 * @param {string} source - Project repository
 * @returns {Promise<{ maxAttempts: number; baseRef: string; metadata: { mergeHead: string; repairFrom: string; }; }>}
 */
const checkRepair = async source => {
  const repairFrom = git(source, ['rev-parse', 'HEAD']);
  git(source, ['checkout', '--quiet', '-b', 'candidate']);
  await writeFile(join(source, 'feature.txt'), 'approved\n');
  git(source, ['add', '.']);
  git(source, ['commit', '--quiet', '-m', 'approved']);
  const mergeHead = git(source, ['rev-parse', 'HEAD']);
  git(source, ['checkout', '--quiet', 'main']);
  return {
    maxAttempts: 1,
    baseRef: mergeHead,
    metadata: { mergeHead, repairFrom },
  };
};

/**
 * Real Git, a real signer and an agent that waits, so the test can break
 * something while it runs.
 * @param {TestContext} t - Cleanup scope
 * @param {typeof checkRepair} [prepare] - Sets up a job of the merge queue
 * @returns {Promise<{ h: ExecutorHarness; id: string; source: string; signer: SignerServer; socket: string; key: SigningKey; done: () => ReturnType<typeof waitForState>; recover: () => Promise<Job>; repo: string; start: string; }>}
 */
const signedRun = async (t, prepare) => {
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const h = await createExecutorHarness();
  cleanup.use(h);
  const source = await createSourceRepo();
  h.track(source);
  const keys = join(h.paths.home, 'keys');
  await mkdir(keys);
  const key = await ensureSigningKey({ keyDir: keys, comment: 'test' });
  const socket = socketPath(h.paths.home, 'sign.sock');
  const signer = await serveSigner({ socket, keyFile: key.keyFile });
  cleanup.defer(() => signer.close());
  const executor = h.executor({ retryMs: 1 });
  cleanup.defer(() => executor.stop());
  await h.services.settings.update('executor', {
    gitUser: { name: 'Ada', email: 'ada@example.com' },
    signing: { enabled: true, socket, publicKey: key.publicKey },
  });
  await h.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `file://${source}`,
    pushBranches: true,
    setupCommand: 'echo work > work.txt',
  });
  const work = await prepare?.(source);
  const { id } = await h.services.queue.enqueue(
    {
      project: 'demo',
      title: 'Edit',
      prompt: 'Go.',
      provider: 'claude',
      ...work,
    },
    { by: prepare ? 'merge-queue' : 'test' }
  );
  const pause = join(h.paths.home, 'pause');
  const pid = join(h.paths.home, 'pid');
  await writeFile(pause, '');
  await h.agentEnv({ FAKE_AGENT_PAUSE_FILE: pause, FAKE_AGENT_PIDFILE: pid });
  await executor.start();
  await waitUntil(() => pathExists(pid));
  const repo = h.paths.repo('demo');
  /** @returns {ReturnType<typeof waitForState>} The settled job */
  const done = async () => {
    await rm(pause);
    return waitForState(h.services, id, ['succeeded', 'failed', 'parked']);
  };
  /**
   * Push what the daemon would push now, five minutes after the last time.
   * @returns {Promise<Job>}
   */
  const recover = async () => {
    h.clock.advance(5 * 60_000);
    await h.services.reviews.recoverPushes(h.nodeId, job =>
      pushJob(h.ctx, job)
    );
    await h.services.reviews.tick();
    return h.services.jobs.get(id);
  };
  const start = git(repo, ['rev-parse', `vespiary/${id}`]);
  return { h, id, source, signer, socket, key, done, recover, repo, start };
};

it('signs and pins the commit of a job whose host went away, and pushes it once the host is back', async t => {
  const { h, id, source, done, recover, repo } = await signedRun(t);
  const away = `${source}-away`;
  h.track(away);
  await rename(source, away);
  const job = await done();
  assert.equal(job.state, 'succeeded', job.error ?? '');
  assert.match(job.pushError ?? '', hostAway);
  const { commit: head } = job.metadata;
  assert.equal(git(repo, ['show', `${head}:work.txt`]), 'work');
  const object = git(repo, ['cat-file', 'commit', head]);
  assert.match(object, /^author Ada <ada@example.com>/m);
  assert.match(object, /^gpgsig -----BEGIN SSH SIGNATURE-----/m);
  assert.equal(
    git(repo, ['rev-parse', `refs/vespiary/unpushed/${id}/${head}`]),
    head
  );
  for (let round = 1; round <= 4; round++) {
    const waiting = await recover();
    assert.equal(waiting.autopilot?.status, 'pending');
    assert.equal(waiting.metadata.pushed, false);
    assert.match(waiting.pushError ?? '', hostAway);
  }
  await rename(away, source);
  const sent = await recover();
  assert.equal(sent.metadata.pushed, true);
  assert.equal(sent.pushError, null);
  assert.equal(git(source, ['rev-parse', `vespiary/${id}`]), head);
  assert.equal(git(repo, ['for-each-ref', 'refs/vespiary']), '');
});

it('saves the commit when the host goes away after the base check', async t => {
  const { h, id, source, signer, socket, key, done, recover } =
    await signedRun(t);
  const away = `${source}-away`;
  h.track(away);
  // The first signature is the last commit, made after the base check.
  await signer.close();
  await rm(socket, { force: true });
  const inner = socketPath(h.paths.home, 'inner.sock');
  const behind = await serveSigner({ socket: inner, keyFile: key.keyFile });
  let gone = false;
  const relay = createServer({ allowHalfOpen: true }, client => {
    if (!gone) {
      gone = true;
      renameSync(source, away);
    }
    const upstream = connect({ path: inner, allowHalfOpen: true });
    client.pipe(upstream).pipe(client);
  });
  relay.listen(socket);
  t.after(async () => {
    relay.close();
    await behind.close();
  });
  const job = await done();
  assert.equal(gone, true);
  assert.equal(job.state, 'succeeded', job.error ?? '');
  assert.equal(job.metadata.pushed, false);
  assert.match(job.pushError ?? '', hostAway);
  // The merge queue tries again after the same text.
  assert.equal(transient(job.pushError ?? ''), true);
  await rename(away, source);
  const sent = await recover();
  assert.equal(sent.metadata.pushed, true, sent.pushError ?? '');
  assert.equal(
    git(source, ['rev-parse', `vespiary/${id}`]),
    job.metadata.commit
  );
});

for (const prepare of [undefined, checkRepair]) {
  it(`keeps work the signer refused without ever committing it unsigned (${prepare?.name ?? 'job'})`, async t => {
    const { h, id, signer, done, repo, start } = await signedRun(t, prepare);
    await signer.close();
    const job = await done();
    assert.equal(job.state, 'failed');
    assert.equal(job.metadata.commit, undefined);
    const ref = git(repo, [
      'for-each-ref',
      '--format=%(refname)',
      'refs/vespiary/unpushed',
    ]);
    assert.match(ref, new RegExp(`^refs/vespiary/unpushed/${id}/`));
    assert.ok(
      job.error?.startsWith('The work is finished but could not be signed: ')
    );
    assert.doesNotMatch(job.error ?? '', /could not sign/);
    assert.ok(job.error?.includes(ref), job.error ?? '');
    assert.equal(git(repo, ['show', `${ref}:work.txt`]), 'work');
    assert.equal(git(repo, ['rev-parse', `vespiary/${id}`]), start);
    const left = await readFile(
      join(h.paths.worktree('demo', id), 'work.txt'),
      'utf8'
    );
    assert.equal(left, 'work\n');
  });
}

it('says once how finished work without a commit goes on', () => {
  const node = /** @type {any} */ ({
    config: { cluster: { nodeName: 'node' } },
  });
  const fix = /unsigned\. Fix the cause, then retry the job\.$/;
  assert.match(uncommittedNotice(node, 'no key', 'refs/kept'), fix);
  for (const next of [
    'Retry the job: it then',
    'Queue the job again as a new',
  ]) {
    const said = uncommittedNotice(node, `on main. ${next}`, 'refs/kept');
    assert.match(said, /unsigned\.$/);
  }
});
