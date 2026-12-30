import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { parseCommit, signedCommitId } from '../commit-payload.mjs';
import { generateSshKey, keyTools } from '../keys.mjs';
import { submitAll } from '../queue/__tests__/queue-lab.mjs';
import { enqueueUnplanned, LENDING } from '../queue/candidate-jobs.mjs';
import { placeCandidate, signsHere } from '../queue/candidate-placement.mjs';
import { control } from '../queue/control.mjs';
import { processProject } from '../queue/processor.mjs';
import { readLane } from '../queue/state.mjs';
import { signForJob } from '../signing.mjs';
import {
  cluster,
  landed,
  leased,
  SATELLITE,
  untilAsked,
} from './lending-lab.mjs';

const methods = /** @type {const} */ (['squash', 'rebase', 'keep']);

describe('a candidate that another node builds', () => {
  for (const mergeMethod of methods) {
    for (const conflicts of [true, false]) {
      it(`gets the signature for exactly its commits (${mergeMethod}, repair ${conflicts ? 'on' : 'off'})`, async test => {
        await using t = await createTestServices();
        const { repo, seen, own, lentRows } = await cluster(t, test, {
          mergeMethod,
          conflicts,
        });
        const { commit, work, publish, submit, review, run } = repo;
        const start = await run('rev-parse', 'main');
        await work('switch', '-qC', 'two', start);
        // A merge lands the reviewed commits themselves, so they are signed.
        for (const [key, value] of own) {
          await work('config', key, value);
        }
        await commit('first\n\nWhy it is needed.', { one: 'one\n' });
        await commit('second', { two: 'two\n' });
        const item = await submit(start);
        await work('switch', '-qC', 'target', start);
        await commit('target', { target: 'target\n' });
        await publish('HEAD');
        for (const [key] of own) {
          await work('config', '--unset', key);
        }
        await review(item);
        const { entry } = await repo.drain(item.id);
        assert.equal(entry.state, 'landed', entry.reason);
        assert.deepEqual(seen.refused, []);
        assert.deepEqual(seen.built, [['Integrate', SATELLITE]]);
        const rows = await lentRows();
        const commits = await landed(repo);
        const added = mergeMethod === 'rebase' ? 2 : 1;
        assert.equal(rows.length, added);
        assert.deepEqual(
          rows.map(row => row.commit).toSorted(),
          commits.slice(-added).toSorted(),
          'this node knows the commits its signatures made'
        );
        for (const row of rows) {
          assert.match(row.sha256, /^[0-9a-f]{64}$/);
          assert.equal(row.jobId, entry.integration);
          assert.equal(row.node, SATELLITE);
        }
        const verified = await run(
          '-c',
          `gpg.ssh.allowedSignersFile=${join(t.paths.home, 'none')}`,
          'log',
          '--format=%G?',
          `-${added}`,
          'main'
        );
        assert.doesNotMatch(verified, /N/, 'every commit is signed');
      });
    }
  }

  it('gets it for each member of a batch', async test => {
    await using t = await createTestServices();
    const { repo, seen, lentRows } = await cluster(t, test, {
      batchSize: 3,
      batchWaitSeconds: 0,
    });
    const ids = await submitAll(repo, ['a', 'b']);
    const first = await repo.drain(ids.a);
    const second = await repo.drain(ids.b);
    assert.equal(first.entry.state, 'landed', first.entry.reason);
    assert.equal(second.entry.state, 'landed', second.entry.reason);
    assert.deepEqual(seen.refused, []);
    assert.ok(seen.built.every(([, node]) => node === SATELLITE));
    const rows = await lentRows();
    const commits = await landed(repo);
    assert.deepEqual(
      rows.map(row => row.commit).toSorted(),
      commits.slice(-2).toSorted()
    );
  });

  it('is built on the node with the key once its conflict was repaired', async test => {
    await using t = await createTestServices();
    const { repo, seen, lentRows } = await cluster(t, test, {
      repairModels: ['claude', 'codex'],
      maxRepairAttempts: 1,
    });
    const { commit, work, publish, submit, review } = repo;
    const start = await commit('start', { file: 'top\nmid\nend\n' });
    await publish('HEAD');
    await commit('work', { file: 'top\nwork\nend\n' });
    const item = await submit(start);
    await review(item);
    await work('switch', '-qC', 'target', start);
    await commit('target', { file: 'top\ntarget\nend\n' });
    await publish('HEAD');
    const waiting = await untilAsked(repo, item.id, ['target\nwork\n']);
    assert.ok(seen.built.length > 0);
    assert.ok(
      seen.built.every(([, node]) => node === t.nodeId),
      JSON.stringify(seen.built)
    );
    const rows = await lentRows();
    assert.deepEqual(rows, [], 'no other node got a signature');
    assert.deepEqual(seen.refused, []);
    const { base: expected, candidate } = waiting;
    const yes = /** @type {const} */ ({
      action: 'approve',
      id: item.id,
      expected,
      candidate,
    });
    await control(repo.ctx, yes, 'person:operator', true);
    const { entry } = await repo.drain(item.id);
    assert.equal(entry.state, 'landed', entry.reason);
  });

  it('is built on the node with the key after a commit that node does not expect', async test => {
    await using t = await createTestServices();
    // The fixture's nodes commit as somebody else than this profile.
    const { repo, seen, lentRows } = await cluster(t, test, {}, 'Release Bot');
    const { a: id } = await submitAll(repo, ['a']);
    const { entry } = await repo.drain(id);
    assert.equal(entry.state, 'landed', entry.reason);
    assert.equal(seen.refused.length, 1);
    assert.match(seen.refused[0], /the committer of this commit is not what/);
    assert.deepEqual(seen.built, [
      ['Integrate', SATELLITE],
      ['Integrate', t.nodeId],
    ]);
    const rows = await lentRows();
    assert.deepEqual(rows, [], 'no other node got a signature');
  });

  it('is built on the node with the key if the other node proves no lease', async test => {
    await using t = await createTestServices();
    const { repo, seen, lentRows } = await cluster(t, test, {});
    seen.old = true;
    const { a: id } = await submitAll(repo, ['a']);
    const { entry } = await repo.drain(id);
    assert.equal(entry.state, 'landed', entry.reason);
    assert.match(seen.refused[0], /is not leased with this token/);
    assert.deepEqual(seen.built.at(-1), ['Integrate', t.nodeId]);
    const rows = await lentRows();
    assert.deepEqual(rows, []);
  });

  it('needs no signature of another node if its own signer holds the key', async test => {
    await using t = await createTestServices();
    const { repo, seen, own, lentRows } = await cluster(t, test, {});
    repo.hooks.signing = job => {
      seen.built.push([job.title.split(' ')[0], String(job.leaseNode)]);
      return own;
    };
    const { a: id } = await submitAll(repo, ['a']);
    const { entry } = await repo.drain(id);
    assert.equal(entry.state, 'landed', entry.reason);
    assert.deepEqual(seen.built, [['Integrate', SATELLITE]]);
    const rows = await lentRows();
    assert.deepEqual(rows, []);
  });

  it('gets none in a queue that requires no signature', async test => {
    await using t = await createTestServices();
    const { repo, seen, lentRows } = await cluster(t, test, {
      requireSignature: false,
    });
    repo.hooks.signing = job => {
      seen.job = job;
      return undefined;
    };
    const { a: id } = await submitAll(repo, ['a']);
    await processProject(repo.ctx, repo.p);
    const keys = await t.services.kv.keys(LENDING);
    assert.deepEqual(keys, [], 'nothing is prepared for lending');
    const job = await t.services.queue.lease({
      nodeId: SATELLITE,
      noFileProjects: true,
    });
    assert.equal(job?.metadata.requireSignature, false);
    assert.equal(job?.nodeAffinity, null);
    await assert.rejects(
      signForJob(
        { services: t.services, clock: t.clock },
        {
          jobId: String(job?.id),
          leaseToken: job?.leaseToken,
          format: 'ssh',
          data: Buffer.from('tree 0\n'),
        }
      ),
      /no git profile that signs/
    );
    await t.services.queue.fail(String(job?.id), String(job?.leaseToken), {
      error: 'stopped',
      retryable: false,
    });
    const rows = await lentRows();
    assert.deepEqual(rows, []);
    assert.equal(typeof id, 'string');
  });
});

/** The conflict comes first, then why its files are not written again.
 * @param {string} state - Why this node takes no such job
 * @param {string} remedy - What changes that
 * @returns {{message:string}} The whole reason */
const reason = (state, remedy) => ({
  message: `Conflicts with main in api.md: only node n_test, which holds the project's signing key, may run the command that regenerates them, but ${state}. ${remedy} and retry, or turn off requireSignature so that another node builds it.`,
});

it('queues a candidate without a plan for the node with the key', async test => {
  await using t = await createTestServices();
  const { repo } = await cluster(t, test, {});
  const { p } = repo;
  // The fixture has no config, which says how many jobs this node runs.
  const config = /** @type {any} */ ({ cluster: { capacity: null } });
  const ctx = { ...repo.ctx, config };
  const job = {
    project: p.id,
    title: 'Regenerate j_x',
    prompt: 'Regenerate conflicted outputs',
    mode: /** @type {const} */ ('rw'),
    metadata: {
      deterministic: true,
      requireSignature: true,
      mergeHead: 'a'.repeat(40),
      generateFrom: 'c'.repeat(40),
    },
  };
  const conflicted = { lead: 'Conflicts with main in api.md', target: 'main' };
  const here = await enqueueUnplanned(
    ctx,
    { requireSignature: true },
    job,
    conflicted
  );
  assert.equal(here.nodeAffinity, t.nodeId);
  assert.equal(here.createdBy, 'merge-queue');
  const unsigned = await enqueueUnplanned(
    ctx,
    { requireSignature: false },
    job,
    conflicted
  );
  assert.equal(unsigned.nodeAffinity, null, 'a queue without signatures');
  const elsewhere = await t.services.queue.lease({
    nodeId: SATELLITE,
    noFileProjects: true,
  });
  assert.equal(elsewhere?.id, unsigned.id, 'the other node gets only that one');
  // A node that takes no jobs runs no command of the repository.
  const generator = () =>
    enqueueUnplanned(ctx, { requireSignature: true }, job, conflicted);

  await t.services.settings.update('swarm', { maxConcurrentJobs: 0 });
  await assert.rejects(
    generator(),
    reason('it takes no jobs (its job limit is 0)', 'Let it take jobs')
  );
  await t.services.settings.update('swarm', { maxConcurrentJobs: 3 });
  const owner = { by: 'test' };
  await t.services.nodes.setDraining(t.nodeId, true, owner);
  await assert.rejects(
    generator(),
    reason('it takes no jobs (it is drained)', 'Let it take jobs')
  );
  await t.services.nodes.setDraining(t.nodeId, false, owner);
  await t.services.nodes.setCapabilities(
    t.nodeId,
    { disable: ['agents'] },
    owner
  );
  await assert.rejects(
    generator(),
    reason('agents are switched off there', 'Switch them on'),
    'the entry says why nobody can build it'
  );
  // Whatever else Git refused about a change stays as it is, and comes first.
  const lead =
    'What would land differs from the reviewed change in api.md. Queue a fix or submit the change on the current target for a new review';
  await assert.rejects(
    placeCandidate(
      ctx,
      { projectId: p.id },
      { requireSignature: true },
      { lead, target: 'main' }
    ),
    {
      message: `${lead}. Only node n_test holds the key that signs this candidate, and agents are switched off there.`,
    }
  );
  await t.services.nodes.setCapabilities(
    t.nodeId,
    { enable: ['agents'] },
    owner
  );
  // A node on its own builds everything itself, as before.
  await t.services.queue.fail(unsigned.id, String(elsewhere?.leaseToken), {
    error: 'stopped',
    retryable: false,
  });
  await t.services.nodes.remove(SATELLITE, { by: 'test' });
  const alone = await enqueueUnplanned(
    ctx,
    { requireSignature: true },
    job,
    conflicted
  );
  assert.equal(alone.nodeAffinity, null);
  // A profile whose key Vespiary holds signs for every node.
  const pair = await generateSshKey(keyTools(), 'held');
  const { id: profileId } = await t.services.git.createProfile({
    name: 'held',
    userName: 'Author',
    userEmail: 'author@example.org',
    signing: 'ssh',
    secret: pair.privateKey,
    publicKey: pair.publicKey,
  });
  await t.services.git.setMapping(p.id, { profileId });
  const held = await signsHere(ctx, p.id);
  assert.equal(held, false);
});

describe('the signer of the node with the key', () => {
  it('signs nothing but the commit the queue prepared', async test => {
    await using t = await createTestServices();
    const { payload, sign, lending, jobId, lentRows } = await leased(t, test);
    const other = 'b'.repeat(40);
    const tag = Buffer.from(
      `object ${lending.first[0]}\ntype commit\ntag v9\ntagger Author <author@example.org> 1700000000 +0000\n\nA release\n`
    );
    const plain = /not one plain commit/;
    /** @type {[string, Buffer, RegExp][]} */
    const refused = [
      ['a tag', tag, plain],
      ['other bytes', Buffer.alloc(2000, 7), plain],
      ['text', Buffer.from('x'), plain],
      ['a trailing object', payload({ message: 'a\0tree 0\n' }), plain],
      ['an encoding', payload({ extra: 'encoding latin1\n' }), plain],
      ['a merged tag', payload({ extra: 'mergetag object 0\n' }), plain],
      ['a signature', payload({ extra: 'gpgsig x\n' }), plain],
      [
        'two authors',
        payload({
          author: `${lending.commits[0].author}\nauthor A <a@b> 1 +0000`,
        }),
        plain,
      ],
      ['another parent', payload({ parents: [other] }), /the parents of/],
      [
        'a second parent',
        payload({ parents: [...lending.first, other] }),
        /the parents of/,
      ],
      ['no parent', payload({ parents: [] }), /the parents of/],
      ['another tree', payload({ tree: other }), /the tree of/],
      [
        'another committer',
        payload({ committer: 'Eve <eve@example.org> 1700000000 +0000' }),
        /the committer of/,
      ],
      [
        'another author',
        payload({ author: 'Eve <eve@example.org> 1700000000 +0000' }),
        /the author of/,
      ],
      ['another message', payload({ message: 'Other\n' }), /the message of/],
    ];
    for (const [what, data, why] of refused) {
      await assert.rejects(sign(data), why, what);
    }
    for (const token of [undefined, 'x'.repeat(43)]) {
      await assert.rejects(
        signForJob(
          { services: t.services, clock: t.clock },
          { jobId, leaseToken: token, format: 'ssh', data: payload() }
        ),
        { code: 'E_FORBIDDEN', message: /is not leased with this token/ },
        "the job's token alone gets nothing"
      );
    }
    const rows = await lentRows();
    assert.deepEqual(rows, [], 'a refusal signs nothing');
    const signed = await sign(payload());
    assert.match(signed.signature, /BEGIN SSH SIGNATURE/);
    const [row] = await lentRows();
    assert.equal(row.commit, signedCommitId(payload(), signed.signature));
    assert.equal(row.jobId, jobId);
    assert.equal(row.bytes, payload().length);
    await assert.rejects(
      sign(payload()),
      /every commit of job \S+ has its signature/,
      'a second signature for the same commit'
    );
    const later = payload({ committer: 'Author <author@example.org> 1 +0000' });
    await assert.rejects(sign(later), /has its signature/);
    const after = await lentRows();
    assert.equal(after.length, 1);
  });

  it('signs nothing once the job ended or the queue stopped waiting for it', async test => {
    await using t = await createTestServices();
    const first = await leased(t, test);
    const { kv, queue } = t.services;
    const { train } = first.lending;
    const worker = await kv.get('merge.train', train);
    await kv.set('merge.train', train, 'j_other');
    await assert.rejects(first.sign(first.payload()), /no longer waits for/);
    await kv.set('merge.train', train, worker);
    // A failed entry keeps its place, and its job can still be running.
    const lane = await readLane(first.repo.ctx, first.repo.p);
    const [entry] = lane.entries;
    const failed = { ...lane, entries: [{ ...entry, state: 'failed' }] };
    await kv.set('merge.queue', lane.key, failed);
    await assert.rejects(first.sign(first.payload()), /no longer waits for/);
    await kv.set('merge.queue', lane.key, lane);
    // The project now uses a profile whose key this node's signer lacks.
    const pair = await generateSshKey(keyTools(), 'other');
    const { id: profileId } = await t.services.git.createProfile({
      name: 'other',
      userName: 'Author',
      userEmail: 'author@example.org',
      signing: 'signer',
      signerSocket: first.socket,
      publicKey: pair.publicKey,
    });
    await t.services.git.setMapping(first.repo.p.id, { profileId });
    await assert.rejects(
      first.sign(first.payload()),
      /primary's signer holds another key than the git profile other/
    );
    await t.services.git.setMapping(first.repo.p.id, { profileId: null });
    await control(
      first.repo.ctx,
      { action: 'remove', id: first.id },
      'o',
      true
    );
    await assert.rejects(first.sign(first.payload()), { code: 'E_FORBIDDEN' });
    await queue
      .fail(first.jobId, first.leaseToken, { error: 'x', retryable: false })
      .catch(() => {});
    await assert.rejects(
      first.sign(first.payload()),
      /is not a running read-write job/
    );
    const rows = await first.lentRows();
    assert.deepEqual(rows, []);
  });

  it('reads a commit strictly', () => {
    const commit = parseCommit(
      Buffer.from(
        `tree ${'a'.repeat(40)}\nparent ${'b'.repeat(40)}\nparent ${'c'.repeat(40)}\nauthor A B <a@b> 1 +0000\ncommitter C <c@d> 2 -0130\n\nSubject\n\nauthor X\n`
      )
    );
    assert.deepEqual(commit.parents, ['b'.repeat(40), 'c'.repeat(40)]);
    assert.equal(commit.author.name, 'A B');
    assert.equal(commit.committer.email, 'c@d');
    assert.equal(commit.message, 'Subject\n\nauthor X\n');
    for (const broken of [
      `tree ${'a'.repeat(39)}\nauthor A <a@b> 1 +0000\ncommitter C <c@d> 2 +0000\n\nx`,
      `tree ${'a'.repeat(40)}\nauthor A <a@b> 1 +0000\ncommitter C <c@d> 2 +0000\nx`,
      `tree ${'a'.repeat(40)}\nauthor A <a@b> 1\ncommitter C <c@d> 2 +0000\n\nx`,
      `tree ${'a'.repeat(40)}\ncommitter C <c@d> 2 +0000\n\nx`,
    ]) {
      assert.throws(() => parseCommit(Buffer.from(broken)), {
        code: 'E_INVALID',
      });
    }
  });
});
