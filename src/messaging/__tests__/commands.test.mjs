import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createProject, createTestServices } from '#test/services.mjs';

import { dispatchChatCommand } from '../commands.mjs';

/** @import { Job } from '../../services/models.d.ts' */
/** @import { Person } from '#services/types.d.ts' */

/** @type {Awaited<ReturnType<typeof createTestServices>>} */
let t;
/** @type {Record<string, Person>} */
let people;

/**
 * @param {string} who
 * @param {string} line
 * @returns {Promise<string | null>}
 */
const run = (who, line) => {
  const [name = '', ...args] = line.split(/\s+/);
  const person = people[who];
  assert.ok(person);
  return dispatchChatCommand(
    {
      services: t.services,
      person,
      platform: 'telegram',
      channelId: 'tg',
      now: t.clock.now(),
    },
    { name, args }
  );
};

/**
 * @param {string} who
 * @param {string} line
 * @param {RegExp} pattern
 */
async function expectReply(who, line, pattern) {
  const output = await run(who, line);
  assert.match(output ?? '', pattern);
}

/**
 * @param {string} title
 * @returns {Promise<Job>}
 */
const enqueue = title =>
  t.services.queue.enqueue(
    { project: 'demo', title, prompt: 'do it' },
    { by: 'test' }
  );

describe('chat commands', () => {
  beforeEach(async () => {
    t = await createTestServices();
    await createProject(t.services, 'demo');
    const olga = await t.services.people.create({
      name: 'Olga',
      roles: ['owner'],
    });
    const abe = await t.services.people.create({
      name: 'Abe',
      roles: ['approver'],
    });
    const mia = await t.services.people.create({
      name: 'Mia',
      roles: ['member'],
    });
    people = {
      owner: olga,
      approver: abe,
      member: mia,
    };
  });
  afterEach(async () => {
    await t.cleanup();
  });

  it('returns null for unknown commands', async () => {
    const output = await run('owner', 'frobnicate');
    assert.equal(output, null);
  });

  it('lists only the commands a role may use', async () => {
    const forMember = await run('member', 'help');
    assert.match(forMember ?? '', /\/status/);
    assert.doesNotMatch(forMember ?? '', /\/cancel/);
    await expectReply('owner', 'help', /\/clear/);
  });

  it('shows status and the queue to any role', async () => {
    await enqueue('first job');
    await expectReply('member', 'status', /0 running, 1 queued/);
    await expectReply('member', 'queue', /1\. `\w{6}` `first job`/);
  });

  it("limits what read commands show to the person's permissions", async () => {
    await createProject(t.services, 'secret');
    const visible = await enqueue('demo work');
    const hidden = await t.services.queue.enqueue(
      {
        project: 'secret',
        title: 'secret work',
        prompt: 'do it',
        priority: 10,
      },
      { by: 'test' }
    );
    people.scoped = await t.services.people.create({
      name: 'Sid',
      permissions: { actions: ['ask', 'queue'], projects: ['demo'] },
    });
    people.silent = await t.services.people.create({
      name: 'Nia',
      permissions: { actions: [] },
    });
    const queue = await run('scoped', 'queue');
    assert.match(queue ?? '', /1\. .*demo work/);
    await expectReply('scoped', 'status', /0 running, 1 queued/);
    assert.doesNotMatch(queue ?? '', /secret work/);
    const jobs = await run('scoped', 'jobs');
    assert.doesNotMatch(jobs ?? '', /secret work/);
    await expectReply('scoped', `job ${visible.id}`, /demo work/);
    const peek = await run('scoped', `job ${hidden.id}`);
    assert.doesNotMatch(peek ?? '', /secret work/);
    assert.match(peek ?? '', /No job/);
    await expectReply('scoped', `prio ${visible.id} bottom`, /now #1\./);
    for (const command of ['status', 'queue', 'jobs', `job ${visible.id}`]) {
      await expectReply('silent', command, /needs the ask permission/);
    }
  });

  it('finds a job by the short id shown in chat', async () => {
    const job = await enqueue('look me up');
    await expectReply('member', `job ${job.id.slice(-6)}`, /look me up/);
    await expectReply('member', 'job xyz', /at least 4 characters/);
  });

  it('shows why a parked job was cancelled beside its error', async () => {
    const { queue } = t.services;
    const { id } = await queue.enqueue(
      { project: 'demo', title: 'x', prompt: 'x', maxAttempts: 1 },
      { by: 'test' }
    );
    const leased = await queue.lease({ nodeId: 'n1' });
    assert.ok(leased);
    await queue.fail(id, leased.leaseToken, { error: 'exit 3' });
    await queue.cancel(id, { by: 'test', reason: 'superseded' });
    await expectReply(
      'member',
      `job ${id}`,
      /\nError: `exit 3`\nCancelled: `superseded`$/
    );
  });

  for (const [command, args] of [
    ['job', ''],
    ['cancel', ''],
    ['prio', ' top'],
    ['park', ''],
    ['resume', ''],
  ]) {
    it(`answers /${command} for out-of-scope exact job IDs like missing IDs`, async () => {
      const hidden = await createProject(t.services, 'secret');
      const job = await t.services.queue.enqueue(
        { project: hidden.id, title: 'Private work', prompt: 'do it' },
        { by: 'test' }
      );
      people.scoped = await t.services.people.create({
        name: 'Sid',
        permissions: { actions: ['ask', 'queue'], projects: ['demo'] },
      });
      const missing = `j_${'0'.repeat(job.id.length - 2)}`;
      const absent = await run(
        'scoped',
        `${command} \`${missing.toUpperCase()}\`${args}`
      );
      const hiddenReply = await run(
        'scoped',
        `${command} \`${job.id.toUpperCase()}\`${args}`
      );
      assert.equal(absent, `No job \`${missing}\`.`);
      assert.equal(hiddenReply, absent.replace(missing, job.id));
    });
  }

  it('refuses queue changes to members', async () => {
    const job = await enqueue('x');
    await expectReply(
      'member',
      `cancel ${job.id}`,
      /needs the queue permission/
    );
    const stored = await t.services.jobs.get(job.id);
    assert.equal(stored.state, 'queued');
  });

  it('cancels, parks, resumes and reprioritizes for approvers, with an audit trail', async () => {
    const job = await enqueue('x');
    await enqueue('y');
    await expectReply('approver', `prio ${job.id} 50`, /priority 50/);
    await expectReply('approver', `park ${job.id}`, /Parked/);
    const parked = await t.services.jobs.get(job.id);
    assert.equal(parked.state, 'parked');
    await expectReply('approver', `resume ${job.id}`, /Resumed/);
    await expectReply('approver', `prio ${job.id} sideways`, /Usage/);
    await expectReply('approver', `cancel ${job.id}`, /Cancelled/);
    const cancelled = await t.services.jobs.get(job.id);
    assert.equal(cancelled.state, 'cancelled');
    const audit = await t.services.audit.list({ limit: 20 });
    assert.ok(
      audit.some(
        entry => entry.action === 'queue.cancel' && entry.actor === 'chat:Abe'
      )
    );
  });

  it('asks for confirmation before clearing and only owners may clear', async () => {
    await enqueue('a');
    await enqueue('b');
    await expectReply('approver', 'clear confirm', /needs the owner role/);
    const reply = await run('owner', 'clear');
    const command = reply?.match(
      /cancels 2 queued job\(s\).*\/(clear confirm [a-f0-9]+)/
    );
    assert.ok(command?.[1]);
    const unconfirmed = await t.services.queue.list({ state: 'queued' });
    assert.equal(unconfirmed.length, 2);
    await expectReply('owner', command[1], /Cleared 2/);
    const cleared = await t.services.queue.list({ state: 'queued' });
    assert.equal(cleared.length, 0);
  });

  it('turns service refusals into text', async () => {
    const job = await enqueue('x');
    await run('owner', `cancel ${job.id}`);
    await expectReply('owner', `park ${job.id}`, /^Could not do that: /);
  });
});
