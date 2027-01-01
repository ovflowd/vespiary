import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { agentIdentity } from '#providers/agent-identity.mjs';
import { createTestServices } from '#test/services.mjs';

import { parseCommit, signedCommitId } from '../commit-payload.mjs';
import { generateSshKey, keyTools } from '../keys.mjs';
import { submitAll } from '../queue/__tests__/queue-lab.mjs';
import {
  LENDING,
  recordCandidate,
  refusedLending,
  REFUSED,
} from '../queue/candidate-jobs.mjs';
import { signForJob } from '../signing.mjs';
import { cluster, leased, SATELLITE } from './lending-lab.mjs';

/** @import { Entry } from '../queue/merge.mjs' */
/** @import {TestServices} from '#test/types.d.ts' */

/** @param {TestServices} t - The primary
 * @returns {Promise<unknown>} Its node without the `agents` capability */
const noAgents = t =>
  t.services.nodes.setCapabilities(
    t.nodeId,
    { enable: [], disable: ['agents'] },
    { by: 'test' }
  );

describe('the commits of a rebase', () => {
  it('get no signature above a commit whose signature was not recorded', async test => {
    await using t = await createTestServices();
    const made = await leased(t, test, { mergeMethod: 'rebase' }, true);
    const { payload, sign, lending, repo, socket, lentRows } = made;
    assert.equal(lending.commits.length, 2);
    // The signer answers with another key, so the first commit is taken but
    // no signed commit is on record.
    const pair = await generateSshKey(keyTools(), 'other');
    const { id: profileId } = await t.services.git.createProfile({
      name: 'other',
      userName: 'Author',
      userEmail: 'author@example.org',
      signing: 'signer',
      signerSocket: socket,
      publicKey: pair.publicKey,
    });
    await t.services.git.setMapping(repo.p.id, { profileId });
    await assert.rejects(sign(payload()), /holds another key/);
    await t.services.git.setMapping(repo.p.id, { profileId: null });
    const none = /has no signature that this node recorded/;
    await assert.rejects(sign(payload({ parents: [] }, 1)), none);
    await assert.rejects(sign(payload({}, 1, 'b'.repeat(40))), none);
    await assert.rejects(sign(payload()), none);
    const rows = await lentRows();
    assert.deepEqual(rows, []);
  });

  it('are signed in order, each on the signed commit below it', async test => {
    await using t = await createTestServices();
    const made = await leased(t, test, { mergeMethod: 'rebase' }, true);
    const { payload, sign, jobId, lentRows } = made;
    // A refused request at the same time changes nothing of the record.
    const [first] = await Promise.all([
      sign(payload()),
      sign(Buffer.from('x')).catch(() => null),
    ]);
    const below = signedCommitId(payload(), String(first?.signature));
    const record = await t.services.kv.get(LENDING, jobId);
    assert.equal(record.below, below);
    assert.equal(record.next, 1);
    for (const parents of [[], made.lending.first, ['b'.repeat(40)]]) {
      await assert.rejects(sign(payload({ parents }, 1)), /the parents of/);
    }
    const second = await sign(payload({}, 1, below));
    assert.match(second.signature, /BEGIN SSH SIGNATURE/);
    await assert.rejects(sign(payload({}, 1, below)), /every commit of job/);
    const rows = await lentRows();
    assert.equal(rows.length, 2);
  });
});

describe('a squash that another node builds', () => {
  it('is signed only with the message the executor composes', async test => {
    await using t = await createTestServices();
    const policy = { mergeMethod: 'squash', conflicts: false };
    const made = await leased(t, test, policy, true);
    const { payload, sign, lending, jobId, repo, lentRows } = made;
    const project = await t.services.projects.get(repo.p.id);
    await t.services.projects.update(repo.p.id, {
      providerOverrides: {
        ...project.providerOverrides,
        commitTrailers: { Tool: '{provider} {model}' },
      },
    });
    const { metadata } = await t.services.jobs.get(jobId);
    const { provider, model } = /** @type {Record<string,string|null>} */ (
      metadata.assisted
    );
    const start = `${lending.title}\n\nVespiary-Job: ${jobId}`;
    const message = `${start}\nTool: ${provider} ${model ?? 'default'}`;
    const head = await repo.work(
      'log',
      '-1',
      '--date=raw',
      '--format=%an <%ae> %ad',
      'refs/heads/two'
    );
    assert.equal(lending.commits[0].author, head);
    /** @type {[string, Parameters<typeof payload>[0], RegExp][]} */
    const refused = [
      [
        'profile author',
        { author: 'Author <author@example.org> 1700000000 +0000', message },
        /the author of/,
      ],
      ['no project trailer', { message: start }, /the message of/],
      ['one more trailer', { message: `${message}\nCloses: #1` }, /message/],
      ['another trailer', { message: `${start}\nTool: x` }, /the message of/],
      [
        'the fallback subject',
        { message: message.replace(String(lending.title), 'Job changes') },
        /the message of/,
      ],
      ['a line end', { message: `${message}\n` }, /the message of/],
      ['a copy of the head', { author: head, message: 'second\n' }, /message/],
      ['the message of the head', { message: 'second\n' }, /the message of/],
    ];
    for (const [what, change, why] of refused) {
      await assert.rejects(sign(payload(change)), why, what);
    }
    const none = await lentRows();
    assert.deepEqual(none, []);
    const signed = await sign(payload({ message }));
    assert.match(signed.signature, /BEGIN SSH SIGNATURE/);
  });

  it('names the agent of the reviewed job, not that of the candidate', async test => {
    await using t = await createTestServices();
    const policy = { mergeMethod: 'squash', conflicts: false };
    const made = await leased(t, test, policy, true);
    const { payload, sign, lending, jobId, repo, id } = made;
    const project = await t.services.projects.get(repo.p.id);
    await t.services.projects.update(repo.p.id, {
      providerOverrides: {
        ...project.providerOverrides,
        commitTrailers: { 'Assisted-by': '{agent}' },
      },
    });
    const source = await t.services.jobs.get(id);
    const candidate = await t.services.jobs.get(jobId);
    const model = source.metadata.model ?? source.model;
    const line = agentIdentity(source.provider, model);
    assert.deepEqual(candidate.metadata.assisted, {
      provider: source.provider,
      model,
      identity: line,
    });
    const message = `${lending.title}\n\nVespiary-Job: ${jobId}\nAssisted-by: ${line}`;
    const signed = await sign(payload({ message }));
    assert.match(signed.signature, /BEGIN SSH SIGNATURE/);
  });

  it('is a copy of the reviewed head where the executor makes one', async test => {
    await using t = await createTestServices();
    const policy = { mergeMethod: 'squash', conflicts: true };
    const made = await leased(t, test, policy, true);
    const { payload, sign, lending, jobId } = made;
    assert.equal(lending.commits[0].message, 'second\n');
    const profile = 'Author <author@example.org> 1700000000 +0000';
    const composed = `${made.repo.p.name}\n\nVespiary-Job: ${jobId}`;
    await assert.rejects(
      sign(payload({ author: profile, message: composed })),
      /the author of/
    );
    await assert.rejects(sign(payload({ author: profile })), /the author of/);
    const signed = await sign(payload());
    assert.match(signed.signature, /BEGIN SSH SIGNATURE/);
  });
});

describe('what a signature is compared with', () => {
  it('is every byte of the message and of both lines of who made it', async test => {
    await using t = await createTestServices();
    const { payload, sign, lending, lentRows } = await leased(t, test);
    const message = String(lending.commits[0].message);
    assert.match(message, /^a\n\nVespiary-Job: a\n$/);
    const other = [
      message.replace('\n\n', '\r\n\r\n'),
      message.replace('\n\n', '\n\n\n'),
      `\n${message}`,
      `${message}\n`,
      message.slice(0, -1),
      message.replace(/\n$/, ' \n'),
      message.replace(/\n$/, '\t\n'),
      message.replace(/\n$/, '\xa0\n'),
      message.replace(/\n$/, '\xe2\x80\xa8\n'),
      `\xef\xbb\xbf${message}`,
      message.replace(/\n$/, '\f\n'),
    ];
    for (const text of other) {
      await assert.rejects(
        sign(payload({ message: text })),
        /the message of/,
        JSON.stringify(text)
      );
    }
    const person = 'Author <author@example.org>';
    for (const committer of [
      `${person} 01700000000 +0000`,
      `${person} 1700000000 +9999`,
      `${person} 1700000000 +0060`,
      `${person} 1700000000 0000`,
    ]) {
      await assert.rejects(sign(payload({ committer })), {
        code: 'E_INVALID',
        message: /names nobody Git would accept/,
      });
    }
    const rows = await lentRows();
    assert.deepEqual(rows, []);
    /**
     * @param {string} name - Bytes of a name
     * @returns {string}
     */
    const author = name =>
      parseCommit(payload({ author: `${name} <a@b> 1 +0000` })).author.name;
    assert.notEqual(author('Jos\xe9'), author('Jos\xff'));
    assert.equal(author('Jos\xc3\xa9'), 'Jos\xc3\xa9');
  });
});

describe('the node that asks for a signature', () => {
  it('gets none without access to the cluster or with a lease that ran out', async test => {
    await using t = await createTestServices();
    const { payload, sign, access, lentRows } = await leased(t, test);
    const { tokens } = t.services;
    await tokens.revoke(access.id);
    await assert.rejects(sign(payload()), {
      code: 'E_FORBIDDEN',
      message: /has no access to the cluster/,
    });
    await tokens.create({
      label: 'again',
      role: 'node',
      scope: `node:${SATELLITE}`,
    });
    t.clock.advance(24 * 60 * 60 * 1000);
    await assert.rejects(sign(payload()), /is not leased with this token/);
    const rows = await lentRows();
    assert.deepEqual(rows, []);
  });

  for (const how of /** @type {const} */ (['ended', 'cancelled'])) {
    it(`gets none for a job that ${how} while the signer worked`, async test => {
      await using t = await createTestServices();
      const made = await leased(t, test);
      const { payload, jobId, leaseToken, lentRows } = made;
      const { queue, jobs, settings } = t.services;
      /**
       * The signer is asked right after this read.
       * @returns {Promise<any>}
       */
      const get = async (/** @type {any} */ section) => {
        if (section === 'executor' && how === 'ended') {
          await queue.complete(jobId, leaseToken, {
            resultSummary: 'INTEGRATED',
            metadata: {},
          });
        } else if (section === 'executor') {
          await queue.cancel(jobId, { by: 'test' });
        }
        return settings.get(section);
      };
      const services = { ...t.services, settings: { ...settings, get } };
      await assert.rejects(
        signForJob(
          { services, clock: t.clock },
          { jobId, leaseToken, format: 'ssh', data: payload() }
        ),
        /is not leased with this token/
      );
      const job = await jobs.get(jobId);
      assert.notEqual(job.state, 'leased');
      const rows = await lentRows();
      assert.deepEqual(rows, [], 'no signature left this node');
    });
  }
});

/** A reviewed change and a later change of the target to the same line.
 * @param {Awaited<ReturnType<typeof cluster>>['repo']} repo - Queue and repository
 * @returns {Promise<Entry>} Its entry once the queue is done with it */
const conflicted = async repo => {
  const { commit, work, publish, submit, review } = repo;
  const start = await commit('start', { file: 'top\nmid\nend\n' });
  await publish('HEAD');
  await commit('work', { file: 'top\nwork\nend\n' });
  const item = await submit(start);
  await review(item);
  await work('switch', '-qC', 'target', start);
  await commit('target', { file: 'top\ntarget\nend\n' });
  await publish('HEAD');
  const { entry } = await repo.drain(item.id, {
    verdict: 'APPROVED',
    answers: [['target\nwork\n']],
  });
  return entry;
};

describe('a candidate that got no signature it could use', () => {
  it('is built on the node with the key if the answer of the signer got lost', async test => {
    await using t = await createTestServices();
    const { repo, seen, lentRows } = await cluster(t, test, {});
    seen.lost = true;
    const { a: id } = await submitAll(repo, ['a']);
    const { entry } = await repo.drain(id);
    assert.equal(entry.state, 'landed', entry.reason);
    assert.deepEqual(seen.built, [
      ['Integrate', SATELLITE],
      ['Integrate', t.nodeId],
    ]);
    const rows = await lentRows();
    assert.equal(rows.length, 1, 'the lost one, never a second');
  });

  it('is built on the node with the key if the queue had prepared no commit', async test => {
    await using t = await createTestServices();
    const { repo, seen, lentRows } = await cluster(t, test, {});
    // As if this node's signer had not answered when the queue planned.
    repo.hooks.end = async job => {
      await t.services.kv.delete(LENDING, job.id);
      return undefined;
    };
    const { a: id } = await submitAll(repo, ['a']);
    const { entry } = await repo.drain(id);
    assert.equal(entry.state, 'landed', entry.reason);
    assert.match(seen.refused[0], /prepared no commit/);
    assert.deepEqual(seen.built.at(-1), ['Integrate', t.nodeId]);
    const rows = await lentRows();
    assert.deepEqual(rows, []);
  });

  it('fails with the reason if the node with the key runs no agents', async test => {
    await using t = await createTestServices();
    const { repo, seen } = await cluster(t, test, {});
    await noAgents(t);
    seen.old = true;
    const { a: id } = await submitAll(repo, ['a']);
    const { entry } = await repo.drain(id);
    assert.equal(entry.state, 'failed');
    assert.equal(
      entry.reason,
      'Only node n_test holds the key that signs this candidate, and agents are switched off there. Switch them on, then retry.'
    );
    assert.deepEqual(seen.built, [['Integrate', SATELLITE]]);
  });

  it('names the conflict first if the node with the key runs no agents', async test => {
    await using t = await createTestServices();
    const { repo, seen, lentRows } = await cluster(t, test, {
      repairModels: ['claude'],
      maxRepairAttempts: 1,
    });
    await noAgents(t);
    const entry = await conflicted(repo);
    assert.equal(entry.state, 'failed');
    assert.equal(
      entry.reason,
      "Conflicts with main in file: the queue can try a repair only on node n_test, which holds the project's signing key, but agents are switched off there. Queue a fix or rebase the work on main, or switch them on and retry."
    );
    assert.equal(entry.settled, undefined, 'a retry stays on offer');
    assert.deepEqual(seen.built, [], 'nothing was built');
    const rows = await lentRows();
    assert.deepEqual(rows, []);
  });

  it('names only the conflict in a queue that repairs none', async test => {
    await using t = await createTestServices();
    const { repo, seen } = await cluster(t, test, { conflicts: false });
    await noAgents(t);
    const entry = await conflicted(repo);
    assert.equal(entry.state, 'failed');
    assert.equal(
      entry.reason,
      'Conflicts with main in file: this queue repairs no conflicts. Queue a fix or rebase the work on main.'
    );
    assert.equal(typeof entry.settled, 'string', 'only a fix helps');
    assert.deepEqual(seen.built, [], 'nothing was built');
  });

  it('names the conflict of one commit of a rebase whose whole change applies', async test => {
    for (const conflicts of [true, false]) {
      await using t = await createTestServices();
      const policy = conflicts
        ? { repairModels: ['claude'], maxRepairAttempts: 1 }
        : { conflicts };
      const lab = await cluster(t, test, { mergeMethod: 'rebase', ...policy });
      const { repo, seen } = lab;
      await noAgents(t);
      const { commit, work, publish, submit, review } = repo;
      const start = await commit('start', { file: 'top\nmid\nend\n' });
      await publish('HEAD');
      await commit('there', { file: 'top\nwork\nend\n' });
      await commit('and back', { file: 'top\nmid\nend\n', more: 'more\n' });
      const item = await submit(start);
      await review(item);
      await work('switch', '-qC', 'target', start);
      await commit('target', { file: 'top\ntarget\nend\n' });
      await publish('HEAD');
      const { entry } = await repo.drain(item.id);
      assert.equal(entry.state, 'failed');
      assert.equal(
        entry.reason,
        conflicts
          ? "Conflicts with main in file: the queue can try a repair only on node n_test, which holds the project's signing key, but agents are switched off there. Queue a fix or rebase the work on main, or switch them on and retry."
          : 'Conflicts with main in file: this queue repairs no conflicts. Queue a fix or rebase the work on main.'
      );
      assert.deepEqual(seen.built, [], 'nothing was built');
    }
  });

  it('names every side of a file that both renamed, and promises no repair', async test => {
    await using t = await createTestServices();
    const { repo } = await cluster(t, test, {
      repairModels: ['claude'],
      maxRepairAttempts: 1,
    });
    await noAgents(t);
    const { commit, work, publish, submit, review } = repo;
    const start = await commit('start', { file: 'top\nmid\nend\n' });
    await publish('HEAD');
    await work('mv', 'file', 'mine');
    await commit('work', {});
    const item = await submit(start);
    await review(item);
    await work('switch', '-qC', 'target', start);
    await work('mv', 'file', 'theirs');
    await commit('target', {});
    await publish('HEAD');
    const { entry } = await repo.drain(item.id);
    assert.equal(
      entry.reason,
      "Conflicts with main in file, mine, theirs: the queue can try a repair only on node n_test, which holds the project's signing key, but agents are switched off there. Queue a fix or rebase the work on main, or switch them on and retry."
    );
  });

  it('names fewer files where the advice would not fit the reason of an entry', async test => {
    await using t = await createTestServices();
    const { repo } = await cluster(t, test, {
      repairModels: ['claude'],
      maxRepairAttempts: 1,
    });
    await noAgents(t);
    const { commit, work, publish, submit, review } = repo;
    const names = [1, 2, 3, 4, 5, 6].map(
      n => `a-rather-long-name-of-a-dashboard-panel-component-${n}.mjs`
    );
    /** @param {string} text - What every file holds
     * @returns {Record<string,string>} The files */
    const all = text => Object.fromEntries(names.map(name => [name, text]));
    const start = await commit('start', all('top\nmid\nend\n'));
    await publish('HEAD');
    await commit('work', all('top\nwork\nend\n'));
    const item = await submit(start);
    await review(item);
    await work('switch', '-qC', 'target', start);
    await commit('target', all('top\ntarget\nend\n'));
    await publish('HEAD');
    const { entry } = await repo.drain(item.id);
    assert.equal(
      entry.reason,
      `Conflicts with main in ${names[0]} and more: the queue can try a repair only on node n_test, which holds the project's signing key, but agents are switched off there. Queue a fix or rebase the work on main, or switch them on and retry.`
    );
    assert.ok(String(entry.reason).length <= 300);
  });

  it('runs again with the answers the queue gave it, not with reported ones', async test => {
    await using t = await createTestServices();
    const { repo } = await cluster(t, test, {});
    const { ctx, p } = repo;
    const { kv, queue } = t.services;
    const input = {
      project: p.id,
      title: 'Integrate j_x',
      prompt: 'Apply the reviewed range',
      mode: /** @type {const} */ ('rw'),
      metadata: { deterministic: true, requireSignature: true },
    };
    const slot = { entry: 'j_x', target: 'main', train: 'x' };
    const job = await queue.enqueue(input, { by: 'merge-queue' });
    await recordCandidate(ctx, job, { answers: ['given'] }, slot);
    const reported = { gitError: 'no signature', answers: ['reported'] };
    const ended = { ...job, state: 'succeeded', metadata: reported };
    const before = await refusedLending(ctx, /** @type {any} */ (ended));
    assert.equal(before, undefined, 'nothing was refused');
    await kv.set(REFUSED, job.id, 'why');
    const again = await refusedLending(ctx, /** @type {any} */ (ended));
    assert.deepEqual(again?.answers, ['given']);
    assert.match(String(again?.why), /This node's signer refused it: why$/);
    const here = { ...ended, nodeAffinity: t.nodeId };
    const pinned = await refusedLending(ctx, /** @type {any} */ (here));
    assert.equal(pinned, undefined, 'a job of this node never runs twice');
  });
});
