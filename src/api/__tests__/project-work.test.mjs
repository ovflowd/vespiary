import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { createProject } from '#test/services.mjs';

import { SESSION_COOKIE_INSECURE } from '../constants.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

const ORIGIN = 'https://hive.example';

/** @type {TestDaemon} */
let d;

/** @type {Map<string, Record<string, string>>} */
const sessions = new Map();

/**
 * Adds somebody in a group for alpha alone, signed in.
 *
 * @param {string} group - The group
 * @returns {Promise<void>}
 */
const inAlpha = async group => {
  const { id } = await d.services.people.create({
    name: group,
    groups: [{ group, projects: ['alpha'] }],
  });
  await d.services.webSessions.addCredential({
    id: `cred-${group}`,
    userLabel: group,
    personId: id,
    publicKey: new Uint8Array([1]),
  });
  const { sessionId } = await d.services.webSessions.create({
    credentialId: `cred-${group}`,
    ttlMs: 3_600_000,
  });
  sessions.set(group, {
    cookie: `${SESSION_COOKIE_INSECURE}=${sessionId}`,
    origin: ORIGIN,
  });
};

/**
 * @param {string} who - The group of who calls
 * @param {string} url - The path under /api/v1
 * @param {object} payload - The body
 * @returns {Promise<{ status: number, body: any }>} The answer
 */
const post = async (who, url, payload) => {
  const response = await d.daemon.server.app.inject({
    method: 'POST',
    url: `/api/v1${url}`,
    headers: { ...sessions.get(who), 'content-type': 'application/json' },
    payload,
  });

  return { status: response.statusCode, body: response.json() };
};

/**
 * @param {string} project - Where
 * @returns {Promise<string>} A job that has ended there
 */
const finished = async project => {
  const { id } = await d.services.queue.enqueue(
    { project, title: 'Work', prompt: 'p' },
    { by: 'cli' }
  );
  await d.services.queue.cancel(id, { by: 'cli' });

  return id;
};

/**
 * @param {string} [job] - What it is about
 * @returns {Promise<number>} An alert
 */
const raise = async job => {
  const { id } = await d.services.eventsLog.append('alert', {
    data: { level: 'warn', kind: 'test', text: job ?? 'server' },
    ...(job && { subject: { kind: 'job', id: job } }),
  });

  return Number(id);
};

/**
 * @param {string} who - The group of who calls
 * @param {string} project - Whose queue
 * @returns {ReturnType<typeof post>} The answer to a preview
 */
const previewFailed = (who, project) =>
  post(who, '/merge-queue', {
    action: 'remove-failed',
    id: project,
    previewFailed: true,
  });

before(async () => {
  d = await startTestDaemon({ modules: routeModules() });
  await d.services.settings.update('dashboard', { origins: [ORIGIN] });
  await createProject(d.services, 'alpha');
  await createProject(d.services, 'bravo');

  for (const group of ['admin', 'developer', 'sre', 'read']) {
    await inAlpha(group);
  }
});

after(() => d.stop());

describe('work in a project', () => {
  it('deletes no job when one of them is in another project', async () => {
    const mine = await finished('alpha');
    const theirs = await finished('bravo');

    for (const body of [{ ids: [mine, theirs] }, { all: true }]) {
      for (const preview of [true, false]) {
        const refused = await post('admin', '/jobs/delete', {
          ...body,
          ...(preview && { preview }),
        });

        assert.equal(refused.status, 403, JSON.stringify(refused.body));
      }
    }

    await d.services.jobs.get(mine);
    const done = await post('admin', '/jobs/delete', { ids: [mine] });
    assert.equal(done.body.deleted, 1, JSON.stringify(done.body));
    await d.services.jobs.get(theirs);
  });

  it('keeps running the merge queue from whoever only steers it', async () => {
    const { id } = await d.services.projects.get('alpha');

    for (const action of ['pause', 'resume', 'retry-failed', 'revoke']) {
      const refused = await post('developer', '/merge-queue', { action, id });

      assert.equal(refused.status, 403, action);
    }
    // Let through, to be told that a folder has no merge queue.
    const run = await post('sre', '/merge-queue', { action: 'pause', id });
    assert.ok(![401, 403, 404].includes(run.status), String(run.status));
    const automatic = await post('sre', '/merge-queue', {
      action: 'automatic',
      id,
    });
    assert.equal(automatic.status, 403);
  });

  it('lists failed entries only for who may run that merge queue', async () => {
    const { id } = await d.services.projects.get('alpha');
    const bravo = await d.services.projects.get('bravo');
    for (const who of ['developer', 'read']) {
      const refused = await previewFailed(who, id);
      assert.equal(refused.status, 403, who);
    }
    const other = await previewFailed('sre', bravo.id);
    assert.equal(other.status, 404);
    // Let through, to be told that a folder has no merge queue.
    const run = await previewFailed('sre', id);
    assert.ok(![401, 403, 404].includes(run.status), String(run.status));
  });

  it('clears the queue of a project the caller operates, and no other', async () => {
    await d.services.queue.enqueue(
      { project: 'alpha', title: 'a', prompt: 'p' },
      { by: 'cli' }
    );
    const bravo = await d.services.projects.get('bravo');
    const { id } = await d.services.projects.get('alpha');

    const all = await post('sre', '/queue/clear', {});
    assert.equal(all.status, 403);
    const other = await post('sre', '/queue/clear', { project: bravo.id });
    assert.equal(other.status, 404);
    const own = await post('sre', '/queue/clear', { project: id });
    assert.equal(own.body.cancelled, 1, JSON.stringify(own.body));
  });

  it('dismisses alerts of the projects the caller operates only', async () => {
    const alpha = await finished('alpha');
    const bravo = await finished('bravo');
    const mine = await raise(alpha);
    const theirs = await raise(bravo);
    const server = await raise();

    for (const ids of [[mine, theirs], [server]]) {
      const refused = await post('sre', '/alerts/dismiss', { ids });
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
    }
    const done = await post('sre', '/alerts/dismiss', { ids: [mine] });
    assert.equal(done.body.dismissed, 1, JSON.stringify(done.body));
    const developer = await post('developer', '/alerts/dismiss', {
      ids: [mine],
    });
    assert.equal(developer.status, 403);
  });

  it('says on each pending approval what the caller may answer', async () => {
    const released = await finished('alpha');
    const { ref } = await d.services.approvals.create({
      kind: 'shell',
      summary: 'Run the release script',
      requestedBy: 'worker',
      jobId: released,
    });
    /**
     * @param {string} who - The group of who reads
     * @returns {Promise<boolean>} Whether it says they may approve
     */
    const approves = async who => {
      const response = await d.daemon.server.app.inject({
        url: `/api/v1/approvals/${ref}`,
        headers: sessions.get(who),
      });

      return response.json().may.approve;
    };

    const developer = await approves('developer');
    assert.equal(developer, true);
    const sre = await approves('sre');
    assert.equal(sre, false);
  });

  it('says on each alert whether the caller may dismiss it', async () => {
    const job = await finished('alpha');
    const id = await raise(job);
    /**
     * @param {string} who - The group of who reads
     * @returns {Promise<unknown>} What the alert says
     */
    const dismissible = async who => {
      const response = await d.daemon.server.app.inject({
        url: '/api/v1/events/recent?limit=100',
        headers: sessions.get(who),
      });
      const { events } = response.json();

      return events.find(
        (/** @type {{ id: number }} */ event) => Number(event.id) === id
      )?.dismissible;
    };

    const sre = await dismissible('sre');
    assert.equal(sre, true);
    // Whoever operates nothing is told of nothing to dismiss.
    const developer = await dismissible('developer');
    assert.equal(developer, undefined);
  });
});
