import assert from 'node:assert/strict';
import { readFile, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it, mock } from 'node:test';

import { SQLITE_BUSY_TIMEOUT_MS } from '#store/constants.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { storeNewerChat } from '#test/newer-chat.mjs';
import { createProject } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';

import { webHeaders } from '../../api/auth/__tests__/session-case.mjs';
import {
  REQUEST_MESSAGE_NAMESPACE,
  WEB_CHANNEL_ID,
  WEB_MESSAGES_PER_HOUR,
  WEB_PENDING_UPLOADS,
} from '../constants.mjs';
import { createMessagingModule } from '../index.mjs';
import { identityOn } from '../model.mjs';
import { deliverInbox } from '../notification-delivery.mjs';
import { validateMessagingSettings } from '../platforms/index.mjs';
import {
  channelsWithWeb,
  dropUnknownUploads,
  pruneWebChat,
  webChatOn,
  webUploadDir,
} from '../web-chat.mjs';
import { slowPolling } from './fixtures/polling.mjs';

/** @import { SQLOutputValue } from 'node:sqlite' */
/** @import { TestDaemon } from '#test/types.d.ts' */

const API = '/api/v1/messaging/web';
const ORIGIN = 'https://hive.example';

/** The smallest PNG: one transparent pixel. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);

const SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
);

/** @type {TestDaemon} */
let d;
/** @type {ReturnType<typeof createMessagingModule>} */
let module;
let host = 0;

/**
 * Adds a person with a passkey and starts a dashboard session for them.
 *
 * @param {string} name - Their name
 * @param {any} [person] - Roles and permissions
 * @returns {Promise<{ id: string, headers: Record<string, string> }>} Their id
 * and the session's headers
 */
const signIn = async (name, person = {}) => {
  const { id } = await d.services.people.create({ name, ...person });
  const credentialId = `cred-${name}`;

  await d.services.webSessions.addCredential({
    id: credentialId,
    userLabel: `${name}'s laptop`,
    personId: id,
    publicKey: new Uint8Array([1]),
  });

  const session = await d.services.webSessions.create({
    credentialId,
    ttlMs: 3_600_000,
  });

  return {
    id,
    headers: {
      ...webHeaders(d.services, session.sessionId),
      origin: ORIGIN,
    },
  };
};

/**
 * Marks rows as stored before access metadata existed.
 * @param {string} personId - Thread owner
 */
const makeLegacy = personId => {
  const db = new DatabaseSync(join(d.home, 'vespiary.db'), {
    timeout: SQLITE_BUSY_TIMEOUT_MS,
  });
  try {
    db.prepare(
      'UPDATE web_chat_messages SET required_projects = NULL WHERE person_id = ?'
    ).run(personId);
  } finally {
    db.close();
  }
};

/**
 * Sends a request.
 *
 * @param {Record<string, string>} headers - Session or token headers
 * @param {string} method - The method
 * @param {string} path - Below the web chat routes
 * @param {{ json?: unknown, raw?: Buffer, name?: string }} [body] - A JSON or
 * raw body
 * @returns {Promise<{ status: number, body: any, headers: Record<string, any>, raw: Buffer }>}
 * The answer
 */
const send = async (headers, method, path, body = {}) => {
  /** @type {Record<string, string>} */
  const extra = {};
  /** @type {string | Buffer | undefined} */
  let payload;

  if (body.json !== undefined) {
    extra['content-type'] = 'application/json';
    payload = JSON.stringify(body.json);
  } else if (body.raw) {
    extra['content-type'] = 'application/octet-stream';
    payload = body.raw;
  }

  if (body.name) {
    extra['x-file-name'] = encodeURIComponent(body.name);
  }

  host += 1;

  const response = await d.daemon.server.app.inject({
    method: /** @type {any} */ (method),
    url: `${path.startsWith('/api/') ? '' : API}${path}`,
    remoteAddress: `198.51.100.${host % 250}`,
    headers: { ...headers, ...extra },
    payload,
  });
  const json = (response.headers['content-type'] ?? '')
    .toString()
    .includes('json');

  return {
    status: response.statusCode,
    body: json ? JSON.parse(response.body) : null,
    headers: response.headers,
    raw: response.rawPayload,
  };
};

/**
 * Waits for an answer in a person's thread and returns the thread.
 *
 * @param {string} personId - Whose
 * @param {(messages: any[]) => boolean} done - When the thread is as wanted
 * @returns {Promise<any[]>} The thread
 */
const threadUntil = async (personId, done) => {
  /** @type {any[]} */
  let messages = [];

  await waitUntil(async () => {
    messages = await d.services.webChat.list(personId);

    return done(messages);
  });

  return messages;
};

before(async () => {
  module = createMessagingModule({
    intervals: slowPolling,
  });
  d = await startTestDaemon({ modules: [module] });
  await d.services.settings.update('dashboard', { origins: [ORIGIN] });
  await waitUntil(
    () => module.hub()?.runtime(WEB_CHANNEL_ID)?.status.status === 'connected'
  );
});

after(() => d.stop());

/**
 * Checks stored results, unread counts and live commands after access changes.
 *
 * @param {Awaited<ReturnType<typeof signIn>>} member - The signed-in member
 * @param {Awaited<ReturnType<typeof createProject>>} project - The job's project
 * @param {{ id: string, leaseToken: string }} job - The leased job
 */
const checkStoredJobVisibility = async (member, project, job) => {
  await d.services.queue.complete(job.id, job.leaseToken, {
    resultSummary: 'Private result',
  });
  const command = { json: { text: `/job ${job.id}` } };
  const posted = await send(member.headers, 'POST', '/messages', command);
  assert.equal(posted.status, 201);
  const [, reply] = await threadUntil(member.id, rows => rows.length === 2);
  assert.match(reply.text, /Private build/);
  assert.ok(reply.text.includes(job.id));
  assert.match(reply.text, /Private result/);
  const path = '/messages?after=0';
  const initial = await send(member.headers, 'GET', path);
  assert.equal(initial.body.unread, 1);

  await d.services.people.update(member.id, {
    permissions: { actions: ['ask'], projects: [] },
  });
  const lookup = await send(member.headers, 'GET', `/api/v1/jobs/${job.id}`);
  assert.equal(lookup.status, 404);
  const history = await send(member.headers, 'GET', path);
  assert.equal(history.status, 200);
  assert.deepEqual(history.body.messages, [posted.body.message]);
  assert.equal(history.body.unread, 0);
  await send(member.headers, 'POST', '/messages', command);
  const denied = await threadUntil(member.id, rows =>
    rows.some(row => row.text.includes('No job'))
  );
  assert.equal(denied.length, 3);
  await d.services.people.update(member.id, {
    permissions: { actions: ['ask'], projects: [project.name] },
  });
  const restored = await send(member.headers, 'GET', path);
  assert.deepEqual(restored.body.messages[1], reply);
  assert.equal(restored.body.unread, 2);
};

/**
 * Checks that queue answers require every referenced project.
 *
 * @param {string} name - The member's name
 * @param {string} firstName - The project that remains visible
 * @param {string} secondName - The project whose access is revoked
 */
const checkQueueVisibility = async (name, firstName, secondName) => {
  const member = await signIn(name, { roles: ['approver'] });
  const first = await createProject(d.services, firstName);
  const second = await createProject(d.services, secondName);
  const jobs = [];
  for (const project of [first, second]) {
    const job = await d.services.queue.enqueue(
      { project: project.id, title: `Build ${project.name}`, prompt: 'work' },
      { by: 'test' }
    );
    jobs.push(job);
  }
  await d.services.people.update(member.id, {
    permissions: {
      actions: ['ask', 'queue'],
      projects: [first.name, second.id],
    },
  });
  const last = jobs.at(-1);
  assert.ok(last);
  let count = 0;
  for (const text of [
    '/help',
    '/queue',
    `/park ${last.id.slice(-6)}`,
    '/jobs',
  ]) {
    await send(member.headers, 'POST', '/messages', { json: { text } });
    count += 2;
    await threadUntil(member.id, messages => messages.length === count);
  }
  const rows = await d.services.webChat.list(member.id);
  assert.match(rows[1]?.text ?? '', /Commands/);
  assert.ok((rows[3]?.text ?? '').includes(`Build ${firstName}`));
  assert.ok((rows[3]?.text ?? '').includes(`Build ${secondName}`));
  assert.match(rows[5]?.text ?? '', /Parked/);
  assert.ok((rows[7]?.text ?? '').includes(`Build ${secondName}`));
  await d.services.people.update(member.id, {
    permissions: { actions: ['ask'], projects: [first.id] },
  });
  const page = await send(member.headers, 'GET', '/messages?limit=4');
  assert.deepEqual(page.body.messages, [rows[1], rows[2], rows[4], rows[6]]);
  assert.equal(page.body.unread, 1);
  await send(member.headers, 'POST', '/messages', {
    json: { text: '/queue' },
  });
  const current = await threadUntil(member.id, messages =>
    messages.some(row => row.text.includes(`Build ${firstName}`))
  );
  assert.ok(current.at(-1).text.includes(`Build ${firstName}`));
  assert.ok(!current.at(-1).text.includes(`Build ${secondName}`));
};

/**
 * Uploads a PNG and reads its stored record for filesystem assertions.
 *
 * @param {Awaited<ReturnType<typeof signIn>>} owner - The uploader
 * @param {string} name - The uploaded file name
 * @returns {Promise<{ upload: { status: number; body: any; headers: Record<string, any>; raw: Buffer; }; stored: any; }>}
 */
const uploadPng = async (owner, name) => {
  const upload = await send(owner.headers, 'PUT', '/uploads', {
    raw: PNG,
    name,
  });
  const stored = /** @type {any} */ (
    await d.services.webChat.upload(owner.id, upload.body.id)
  );

  return { upload, stored };
};

describe('dashboard chat', () => {
  it('hides stored /job results and their unread count when access ends', async () => {
    const member = await signIn('Lookup', { roles: ['member'] });
    const project = await createProject(d.services, 'lookup');
    await d.services.queue.enqueue(
      {
        project: project.id,
        title: 'Private build',
        prompt: 'work',
      },
      { by: 'test' }
    );
    const job = await d.services.queue.lease({ nodeId: 'node' });
    assert.ok(job);
    await checkStoredJobVisibility(member, project, job);
  });

  it('requires every project in a list reply and keeps ordinary answers', () =>
    checkQueueVisibility('Lists', 'one', 'two'));

  it('lets an owner decide requests from their own token on the dashboard', async () => {
    const owner = await signIn('Self', { roles: ['owner'] });
    const issued = await send(owner.headers, 'POST', '/api/v1/tokens', {
      json: { permissions: ['owner'], label: 'worker' },
    });
    assert.equal(issued.status, 201);
    const agent = { authorization: `Bearer ${issued.body.token}` };
    for (const action of ['approve', 'deny']) {
      const asked = await send(agent, 'POST', '/api/v1/approvals', {
        json: { kind: 'deploy', summary: 'Deploy' },
      });
      assert.equal(asked.status, 201);
      const path = `/api/v1/approvals/${asked.body.ref}/${action}`;
      const forbidden = await send(agent, 'POST', path);
      assert.equal(forbidden.status, 403);
      const res = await send(owner.headers, 'POST', path);
      assert.equal(res.status, 200);
      assert.equal(
        res.body.state,
        action === 'approve' ? 'approved' : 'denied'
      );
    }
  });
  it('pages and counts dialogue separately from stored notices', async () => {
    const owner = await signIn('Dialogue', { roles: ['owner'] });
    const personId = owner.id;
    const baseline = await send(owner.headers, 'GET', '/api/v1/notifications');
    const reply = await d.services.webChat.append({
      personId,
      direction: 'out',
      kind: 'text',
      text: 'Ready',
    });
    const progress = await d.services.webChat.append({
      personId,
      direction: 'out',
      kind: 'progress',
      requestId: 'r_demo',
      text: 'Checking',
    });
    for (const [kind, text] of /** @type {const} */ ([
      ['notice', 'Alert: job'],
      ['progress', '3 updates'],
      ['text', 'ℹ️ **Release notes**\nPublished\n\n_14:05 UTC_'],
      [
        'text',
        'warning · Native CI assertion diffs _(token=...)_ · Waiting for a reply',
      ],
    ])) {
      await d.services.webChat.append({
        personId,
        direction: 'out',
        kind,
        text,
      });
    }
    await makeLegacy(personId);
    const newest = await send(owner.headers, 'GET', '/messages?limit=1');
    assert.deepEqual(newest.body.messages, [progress]);
    assert.equal(newest.body.unread, 2);
    const older = await send(
      owner.headers,
      'GET',
      `/messages?before=${progress.id}&limit=1`
    );
    assert.deepEqual(older.body.messages, [reply]);
    const marked = await send(owner.headers, 'POST', '/read', {
      json: { messageId: progress.id },
    });
    assert.equal(marked.body.unread, 0);
    const inbox = await send(owner.headers, 'GET', '/api/v1/notifications');
    assert.equal(inbox.body.count, baseline.body.count);
    const activity = inbox.body.items.flatMap((/** @type {any} */ row) => [
      row,
      ...(row.history ?? []),
    ]);
    for (const title of ['3 updates', 'Alert: job', '**Release notes**']) {
      assert.ok(activity.some((/** @type {any} */ row) => row.title === title));
    }
  });

  it('counts a delivered job once and hides it when project access ends', async () => {
    const member = await signIn('Digest', { roles: ['member'] });
    const hub = module.hub();
    assert.ok(hub);
    const path = '/api/v1/notifications';
    const baseline = await send(member.headers, 'GET', path);
    await createProject(d.services, 'shipping');
    const actor = { by: 'test' };
    const job = await d.services.queue.enqueue(
      { project: 'shipping', title: 'Project release', prompt: 'work' },
      actor
    );
    await d.services.queue.park(job.id, actor);
    const initial = await send(member.headers, 'POST', path, {
      json: {
        action: 'delivery',
        kinds: ['job'],
        channels: ['web'],
        start: 0,
        end: 0,
      },
    });
    assert.equal(initial.body.count, baseline.body.count);
    const notice = initial.body.items.find(
      (/** @type {any} */ row) => row.path === `/jobs/${job.id}`
    );
    assert.equal(notice.severity, 'info');
    await deliverInbox({ ...d.daemon.ctx, hub });
    const sent = await d.services.kv.get(
      'notification-sent',
      `person:${member.id}:web`
    );
    assert.ok(sent.includes(notice.key));
    const delivered = await send(member.headers, 'GET', path);
    assert.deepEqual(delivered.body.items, initial.body.items);
    assert.equal(delivered.body.count, initial.body.count);

    for (const kind of /** @type {const} */ (['notice', 'text'])) {
      await d.services.webChat.append({
        personId: member.id,
        direction: 'out',
        kind,
        text: 'info · Build · succeeded\nwarning · Project release · parked',
      });
    }
    await makeLegacy(member.id);
    await d.services.people.update(member.id, {
      permissions: { actions: ['ask'], projects: [] },
    });
    const hidden = await send(member.headers, 'GET', `/api/v1/jobs/${job.id}`);
    assert.equal(hidden.status, 404);
    const inbox = await send(member.headers, 'GET', path);
    assert.equal(inbox.status, 200);
    assert.deepEqual(inbox.body.items, []);
    assert.equal(inbox.body.count, 0);
    const chat = await send(member.headers, 'GET', '/messages');
    assert.deepEqual(chat.body.messages, []);
    assert.equal(chat.body.unread, 0);
  });

  it('hides stored /job results when access ends, with a project lookup', async () => {
    const member = await signIn('Lookup main', { roles: ['member'] });
    const project = await createProject(d.services, 'lookup2');
    const other = await createProject(d.services, 'lookup-other');
    const unrelated = await d.services.queue.enqueue(
      { project: other.id, title: 'Other build', prompt: 'work', priority: 1 },
      { by: 'test' }
    );
    const target = await d.services.queue.enqueue(
      { project: project.id, title: 'Private build', prompt: 'work' },
      { by: 'test' }
    );
    const job = await d.services.queue.lease({
      nodeId: 'node',
      projects: [project.id],
    });
    assert.ok(job);
    assert.equal(job.id, target.id);
    const otherJobs = await d.services.queue.list({ project: other.id });
    assert.equal(
      otherJobs.find(row => row.id === unrelated.id)?.state,
      'queued'
    );
    await d.services.queue.cancel(unrelated.id, { by: 'test' });
    await checkStoredJobVisibility(member, project, job);
  });

  it('requires every project in a list reply, checking each queue command', () =>
    checkQueueVisibility('Lists main', 'uno', 'dos'));

  it('keeps new addressed notices even when they start like a digest', async () => {
    const member = await signIn('Maintenance', { roles: ['member'] });
    const texts = [
      'info · Maintenance tonight',
      'info · release · built successfully',
    ];
    for (const text of texts) {
      await module
        .hub()
        ?.notifyNow({ kind: 'info', text, to: ['Maintenance'] });
    }
    const inbox = await send(member.headers, 'GET', '/api/v1/notifications');
    const posts = inbox.body.items.flatMap((/** @type {any} */ item) => [
      item,
      ...(item.history ?? []),
    ]);
    for (const text of texts) {
      assert.ok(posts.some((/** @type {any} */ item) => item.title === text));
    }
    const state = await d.services.webChat.readState(member.id);
    assert.equal(state.unread, texts.length);
  });

  it('removes owner and approval notices from history and unread after revocation', async () => {
    const owner = await signIn('Former', { roles: ['owner'] });
    const hub = module.hub();
    assert.ok(hub);
    await hub.notifyNow({ kind: 'progress', text: 'private' });
    await d.services.approvals.create({
      kind: 'deploy',
      summary: 'private',
      requestedBy: 'bot',
    });
    await hub.progress.idle();
    await hub.drainOutbox();
    const initial = await send(owner.headers, 'GET', '/messages');
    assert.equal(initial.body.unread, 0);
    assert.deepEqual(initial.body.messages, []);
    const stored = await d.services.webChat.list(owner.id);
    assert.ok(stored.length >= 2);
    await d.services.people.update(owner.id, { roles: ['member'] });
    const remaining = await d.services.webChat.list(owner.id);
    assert.deepEqual(remaining, []);
    const read = await d.services.webChat.readState(owner.id);
    assert.equal(read.unread, 0);
  });
  it('checks project scope before delivery and again on history and unread reads', async () => {
    const reviewer = await signIn('Scoped', { roles: ['approver'] });
    await createProject(d.services, 'release');
    const job = await d.services.queue.enqueue(
      { project: 'release', title: 't', prompt: 'p' },
      { by: 'test' }
    );
    const hub = module.hub();
    assert.ok(hub);
    const input = {
      kind: 'test',
      summary: 'project detail',
      jobId: job.id,
      requestedBy: 'bot',
    };
    await d.services.approvals.create(input);
    await hub.progress.idle();
    await hub.drainOutbox();
    const initial = await d.services.webChat.readState(reviewer.id);
    assert.equal(initial.unread, 1);
    await d.services.approvals.create(input);
    await hub.progress.idle();
    await d.services.people.update(reviewer.id, {
      permissions: { actions: ['ask', 'approve'], projects: [] },
    });
    await hub.drainOutbox();
    const restricted = await send(reviewer.headers, 'GET', '/messages?after=0');
    assert.equal(restricted.body.unread, 0);
    assert.deepEqual(restricted.body.messages, []);
    await d.services.people.update(reviewer.id, { permissions: null });
    const restored = await d.services.webChat.readState(reviewer.id);
    assert.equal(restored.unread, 1);
  });
  it('routes notices by person, counts unread and attaches live approval refs', async () => {
    const reviewer = await signIn('Reviewer', { roles: ['approver'] });
    const member = await signIn('Reader', { roles: ['member'] });
    const scoped = await signIn('ScopedReviewer', {
      roles: ['member'],
      permissions: { actions: ['ask', 'approve'], projects: [] },
    });
    const restricted = await signIn('Restricted', {
      roles: ['member'],
      permissions: { actions: ['ask'], channels: ['other'] },
    });
    const hub = module.hub();
    assert.ok(hub);
    await hub.notifyNow({
      kind: 'alert',
      text: 'Low disk',
      to: ['Reviewer', 'Restricted'],
    });
    await hub.notifyNow({
      kind: 'info',
      text: 'Elsewhere',
      to: ['Reviewer'],
      channel: 'other',
    });
    const approval = await d.services.approvals.create({
      kind: 'deploy',
      summary: 'Ship it?',
      requestedBy: 'orchestrator',
    });
    await hub.progress.idle();
    await hub.drainOutbox();
    const read = await send(reviewer.headers, 'GET', '/messages');
    assert.equal(read.body.unread, 0);
    assert.deepEqual(read.body.messages, []);
    const stored = await d.services.webChat.list(reviewer.id);
    assert.match(stored[0]?.text ?? '', /Low disk/);
    const card = stored[1];
    assert.ok(card);
    assert.deepEqual(card.parts, [{ type: 'approval', ref: approval.ref }]);
    const marked = await send(reviewer.headers, 'POST', '/read', {
      json: { messageId: card.id },
    });
    assert.equal(marked.body.unread, 0);
    for (const person of [member, restricted, scoped]) {
      const messages = await d.services.webChat.list(person.id);
      assert.deepEqual(messages, []);
    }
  });

  it('routes instance updates to owners and dashboard replies only to their poster', async () => {
    const owner = await signIn('Operator', { roles: ['owner'] });
    const poster = await signIn('Poster', { roles: ['member'] });
    const hub = module.hub();
    assert.ok(hub);
    await hub.notifyNow({ kind: 'progress', text: 'Failed build' });
    const request = await d.services.requests.post({
      source: 'web',
      personId: poster.id,
      fromLabel: 'Poster',
      text: 'What happened?',
    });
    await d.services.requests.reply(request.id, 'Timed out', {
      by: 'orchestrator',
    });
    await hub.sweepReplies();
    await hub.sweepReplies();
    const updates = await d.services.webChat.list(owner.id);
    assert.equal(updates.length, 1);
    assert.match(updates[0]?.text ?? '', /Failed build/);
    const replies = await d.services.webChat.list(poster.id);
    assert.equal(replies.length, 1);
    assert.equal(replies[0]?.requestId, request.id);
  });

  for (const [timing, expected] of /** @type {const} */ ([
    ['before', 0],
    ['after', 1],
    ['after legacy', 1],
    ['after retried legacy', 2],
  ])) {
    it(`protects dashboard replies when project access ends ${timing} delivery`, async t => {
      const project = await createProject(
        d.services,
        `relay-${timing.replaceAll(' ', '-')}`
      );
      const poster = await signIn(`Poster-${timing}`, {
        roles: ['member'],
        permissions: { actions: ['ask'], projects: [project.name] },
      });
      const request = await d.services.requests.post({
        source: 'web',
        personId: poster.id,
        fromLabel: 'Poster',
        text: 'What happened?',
      });
      // Pause the event-driven sweep until the intended delivery point.
      const pending = t.mock.method(
        d.services.requests,
        'undeliveredReplies',
        async () => []
      );
      const reply = await d.services.requests.reply(
        request.id,
        'Private result',
        {
          by: 'orchestrator',
          projectId: project.id,
        }
      );
      const hub = module.hub();
      assert.ok(hub);
      if (timing.endsWith('legacy')) {
        const message = await d.services.webChat.append({
          personId: poster.id,
          direction: 'out',
          kind: 'text',
          requestId: request.id,
          text: reply.text,
        });
        // An interrupted relay leaves the first copy untracked when the sweep retries.
        if (timing === 'after legacy') {
          await d.services.requests.markDelivered(reply.id, String(message.id));
        }
      }
      if (timing !== 'before') {
        pending.mock.restore();
        await hub.sweepReplies();
        const messages = await d.services.webChat.list(poster.id);
        assert.equal(messages.length, expected);
        assert.match(messages[0]?.text ?? '', /Private result/);
      }
      await d.services.people.update(poster.id, {
        permissions: { actions: ['ask'], projects: [] },
      });
      if (timing === 'before') {
        pending.mock.restore();
      }
      await hub.sweepReplies();
      const restricted = await send(poster.headers, 'GET', '/messages?after=0');
      assert.deepEqual(restricted.body.messages, []);
      assert.equal(restricted.body.unread, 0);
      await d.services.people.update(poster.id, { permissions: null });
      await hub.sweepReplies();
      const restored = await d.services.webChat.list(poster.id);
      assert.equal(restored.length, expected);
    });
  }

  it('drops a reply when another person aliases the deleted poster ID', async () => {
    const poster = await signIn('DeletedPoster');
    const request = await d.services.requests.post({
      source: 'web',
      personId: poster.id,
      fromLabel: 'DeletedPoster',
      text: 'Private question',
    });
    await d.services.people.remove(poster.id);
    const other = await d.services.people.create({
      name: 'OtherPoster',
      aliases: [poster.id],
    });
    await d.services.requests.reply(request.id, 'Private reply', {
      by: 'orchestrator',
    });
    await module.hub()?.sweepReplies();
    const rows = await d.services.webChat.list(other.id);
    assert.deepEqual(rows, []);
    const waiting = await d.services.requests.undeliveredReplies();
    assert.ok(!waiting.some(row => row.requestId === request.id));
  });

  it('refuses typed web decisions on another person’s approval', async () => {
    const reviewer = await signIn('WebReviewer', { roles: ['owner'] });
    const approval = await d.services.approvals.create({
      kind: 'deploy',
      summary: 'Check',
      requestedBy: 'bot',
    });
    for (const answer of ['yes', '/deny']) {
      const posted = await send(reviewer.headers, 'POST', '/messages', {
        json: { text: `${answer} ${approval.ref}` },
      });
      assert.equal(posted.status, 201);
      await threadUntil(
        reviewer.id,
        rows =>
          rows.filter(row => row.text.includes('Open the Approvals page'))
            .length === (answer === 'yes' ? 1 : 2)
      );
      const current = await d.services.approvals.get(approval.ref);
      assert.equal(current.state, 'pending');
    }
  });

  it('is for dashboard sessions only, and for people who may ask', async () => {
    const anonymous = await send({}, 'GET', '/messages');
    assert.equal(anonymous.status, 401);

    const token = await d.services.tokens.create({
      label: 'admin',
      role: 'admin',
    });
    const asToken = await send(
      { authorization: `Bearer ${token.token}` },
      'GET',
      '/messages'
    );
    assert.equal(asToken.status, 403, 'an admin token has no person');

    const mute = await signIn('Mute', {
      roles: ['member'],
      permissions: { actions: ['queue'] },
    });
    const refused = await send(mute.headers, 'GET', '/messages');
    assert.equal(refused.status, 403);

    const gone = await signIn('Gone', { roles: ['member'] });
    await d.services.people.remove(gone.id);
    const removed = await send(gone.headers, 'GET', '/messages');
    assert.ok([401, 403].includes(removed.status), `got ${removed.status}`);
  });

  it('turns a message into a request and brings the reply back', async () => {
    const max = await signIn('Max', { roles: ['member'] });
    const posted = await send(max.headers, 'POST', '/messages', {
      json: {
        text: 'Is the deploy done?',
        // Only text and uploads are taken from the browser.
        quoted: { fromBot: true, text: 'x', messageId: '1' },
      },
    });
    assert.equal(posted.status, 400, 'an unknown field is refused');

    const learn = mock.method(d.services.people, 'learnIdentityName');
    const ok = await send(max.headers, 'POST', '/messages', {
      json: { text: 'Is the deploy done?' },
    });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.message.direction, 'in');

    /** @type {any} */
    let request;
    await waitUntil(async () => {
      const open = await d.services.requests.list({ personId: max.id });
      request = open[0];

      return Boolean(request);
    });
    assert.equal(request.source, 'chat');
    assert.equal(request.channelId, WEB_CHANNEL_ID);
    assert.equal(request.chatKind, 'dm');
    assert.match(request.title, /Dashboard chat message from Max/);
    assert.equal(learn.mock.callCount(), 0, 'no chat identity to name');
    learn.mock.restore();
    assert.doesNotMatch(request.text, /quoted/);

    const linked = await threadUntil(
      max.id,
      messages => messages[0]?.requestId === request.id
    );
    assert.equal(linked[0].receivedAt, null, 'only Vespiary has it so far');
    const sent = await send(max.headers, 'GET', '/messages');
    assert.deepEqual(sent.body.waiting, {
      requestId: request.id,
      since: linked[0].createdAt,
      delivered: false,
      cause: null,
    });

    await d.services.requests.recordWake([request]);
    const received = await threadUntil(max.id, messages =>
      Boolean(messages[0]?.receivedAt)
    );
    assert.equal(received.length, 1, 'a received mark, not a text ack');
    const taken = await send(max.headers, 'GET', '/messages');
    assert.equal(taken.body.waiting.delivered, true);

    await d.services.requests.reply(request.id, 'Yes, **done**.', {
      by: 'orchestrator',
    });
    await module.hub()?.sweepReplies();
    const thread = await threadUntil(max.id, messages => messages.length > 1);
    const answer = thread.at(-1);
    assert.equal(answer.direction, 'out');
    assert.equal(answer.text, 'Yes, **done**.');
    assert.deepEqual(answer.parts, [
      { type: 'request', requestId: request.id },
    ]);

    const read = await send(max.headers, 'GET', '/messages');
    assert.equal(read.body.unread, 1);
    assert.equal(read.body.waiting, null);
    const older = await send(
      max.headers,
      'GET',
      `/messages?before=${answer.id}&limit=1`
    );
    assert.deepEqual(older.body.messages, [thread.at(-2)]);
    const start = await send(
      max.headers,
      'GET',
      `/messages?before=${thread[0].id}`
    );
    assert.deepEqual(start.body.messages, []);
    /** @type {any[]} */
    const told = [];
    const stop = d.daemon.ctx.events.on('webchat.message', event =>
      told.push(event.data)
    );
    const marked = await send(max.headers, 'POST', '/read', {
      json: { messageId: answer.id },
    });
    stop();
    assert.equal(marked.body.unread, 0);
    assert.deepEqual(told, [{ personId: max.id }], 'other tabs clear too');
    const back = await send(max.headers, 'POST', '/read', {
      json: { messageId: 0 },
    });
    assert.equal(back.body.readId, answer.id, 'never moves back');
  });

  it('tells another owner, never the sender, that a message waits, and opens none of it', async () => {
    const sender = await signIn('Sender', { roles: ['owner'] });
    const other = await signIn('Other', { roles: ['owner'] });
    await send(sender.headers, 'POST', '/messages', {
      json: { text: 'Tell me more' },
    });
    /** @type {any} */
    let request;
    await waitUntil(async () => {
      [request] = await d.services.requests.list({ personId: sender.id });

      return Boolean(request);
    });
    await d.services.requests.handOff(request.id, 'Needs a person', {
      by: 'orchestrator',
    });
    /**
     * @param {Record<string, string>} headers - Whose session
     * @returns {Promise<{ bell: any; badge: any; }>}
     */
    const asked = async headers => {
      const inbox = await send(headers, 'GET', '/api/v1/notifications');
      const status = await send(headers, 'GET', '/api/v1/status');

      return {
        bell: inbox.body.items.some(
          (/** @type {any} */ item) =>
            item.title === request.title && item.path === '/requests'
        ),
        badge: status.body.requests.waitingForHuman,
      };
    };
    const mine = await asked(sender.headers);
    const theirs = await asked(other.headers);
    assert.deepEqual(mine, { bell: false, badge: 0 });
    assert.deepEqual(theirs, { bell: true, badge: 0 });
    await d.services.requests.close(request.id, { by: 'test' });
  });

  it('answers commands in the thread and lists those a person may run', async () => {
    const olga = await signIn('Olga', { roles: ['observer'] });
    const commands = await send(olga.headers, 'GET', '/commands');
    const names = new Set(
      commands.body.commands.map((/** @type {any} */ c) => c.name)
    );
    assert.ok(names.has('status'));
    assert.ok(!names.has('cancel'), 'an observer may not cancel');

    await send(olga.headers, 'POST', '/messages', { json: { text: '/link' } });
    const thread = await threadUntil(olga.id, messages => messages.length > 1);
    assert.match(thread.at(-1).text, /No link code needed/);
    const chat = await send(olga.headers, 'GET', '/messages');
    assert.equal(chat.body.messages.at(-1)?.id, thread.at(-1).id);
  });

  it('keeps one person out of another person thread', async () => {
    const ana = await signIn('Ana', { roles: ['member'] });
    const bob = await signIn('Bob', { roles: ['member'] });

    await send(ana.headers, 'POST', '/messages', { json: { text: 'mine' } });
    const theirs = await send(bob.headers, 'GET', '/messages');
    assert.deepEqual(theirs.body.messages, []);
  });

  it('takes files from owners only, detects their type and serves them to the uploader', async () => {
    const owner = await signIn('Claudio', { roles: ['owner'] });
    const member = await signIn('Mia', { roles: ['member'] });

    const untrusted = await send(member.headers, 'PUT', '/uploads', {
      raw: PNG,
      name: 'pixel.png',
    });
    assert.equal(untrusted.status, 403);

    const svg = await send(owner.headers, 'PUT', '/uploads', {
      raw: SVG,
      name: 'logo.png',
    });
    assert.equal(svg.status, 400, 'SVG never passes the type check');

    const upload = await send(owner.headers, 'PUT', '/uploads', {
      raw: PNG,
      name: 'Fünf pixel.png',
    });
    assert.equal(upload.status, 201);
    assert.equal(upload.body.kind, 'image');
    assert.equal(upload.body.mime, 'image/png');
    assert.doesNotMatch(JSON.stringify(upload.body), /\/files\//);

    const notMine = await send(
      member.headers,
      'GET',
      `/uploads/${upload.body.id}`
    );
    assert.equal(notMine.status, 404);

    const mine = await send(owner.headers, 'GET', `/uploads/${upload.body.id}`);
    assert.equal(mine.status, 200);
    assert.equal(mine.headers['content-type'], 'image/png');
    assert.equal(mine.headers['x-content-type-options'], 'nosniff');
    assert.equal(mine.headers['cache-control'], 'private, no-store');
    assert.match(String(mine.headers['content-security-policy']), /sandbox/);
    assert.match(String(mine.headers['content-disposition']), /^inline;/);
    assert.match(
      String(mine.headers['content-disposition']),
      /filename\*=UTF-8''F_nf%20pixel\.png/,
      'decoded from the header, then sanitized'
    );
    assert.deepEqual(mine.raw, PNG);

    const posted = await send(owner.headers, 'POST', '/messages', {
      json: { text: 'Look', uploads: [upload.body.id] },
    });
    assert.equal(posted.status, 201);
    assert.equal(posted.body.message.parts[0].type, 'image');

    const again = await send(owner.headers, 'POST', '/messages', {
      json: { text: 'Again', uploads: [upload.body.id] },
    });
    assert.equal(again.status, 400, 'an upload goes with one message');

    /** @type {any} */
    let request;
    await waitUntil(async () => {
      const open = await d.services.requests.list({ personId: owner.id });
      request = open.find((/** @type {any} */ r) => r.text.includes('Look'));

      return Boolean(request);
    });
    const stored = /** @type {any} */ (
      await d.services.webChat.upload(owner.id, upload.body.id)
    );
    assert.ok(request.text.includes(stored.path), 'stored once, not twice');
    assert.ok(
      basename(stored.path).startsWith(`${owner.id}.`),
      'the name says whose it is'
    );
  });

  it('refuses a file over the attachment limit before reading it', async () => {
    const owner = await signIn('Ola', { roles: ['owner'] });
    const messaging = await d.services.settings.get('messaging');
    await d.services.settings.update('messaging', {
      ...messaging,
      attachments: { ...messaging.attachments, maxBytes: 16 },
    });

    try {
      const big = await send(owner.headers, 'PUT', '/uploads', {
        raw: PNG,
        name: 'pixel.png',
      });
      assert.equal(big.status, 400);
      assert.match(big.body.error.message, /attachment limit/);
    } finally {
      await d.services.settings.update('messaging', messaging);
    }
  });

  it('deletes unsent uploads, and files nobody knows after the retention', async () => {
    const owner = await signIn('Pia', { roles: ['owner'] });
    const { upload, stored } = await uploadPng(owner, 'pixel.png');
    const stray = join(webUploadDir(d.daemon.ctx.paths), 'stray.png');
    await writeFile(stray, PNG);

    await unlink(stored.path);
    await symlink(stray, stored.path);
    const replaced = await send(
      owner.headers,
      'GET',
      `/uploads/${upload.body.id}`
    );
    assert.equal(replaced.status, 404);

    const later = Date.now() + 2 * 3_600_000;
    const messaging = await d.services.settings.get('messaging');
    const at = (/** @type {number} */ now) => ({
      ...d.daemon.ctx,
      clock: { ...d.daemon.ctx.clock, now: () => now },
    });
    await pruneWebChat(at(later), messaging);

    const forgotten = await d.services.webChat.upload(owner.id, upload.body.id);
    assert.equal(forgotten, null);
    await assert.rejects(stat(stored.path), { code: 'ENOENT' });
    await dropUnknownUploads(at(later));
    const kept = await readFile(stray);
    assert.deepEqual(kept, PNG);
    await dropUnknownUploads(at(later + 90 * 24 * 3_600_000));
    await assert.rejects(readFile(stray), { code: 'ENOENT' });
  });

  it('limits a person to their hourly messages', async () => {
    const ivo = await signIn('Ivo', { roles: ['member'] });
    const limiter = /** @type {any} */ (module.hub()).limiter;

    for (let i = 0; i < WEB_MESSAGES_PER_HOUR; i += 1) {
      limiter.take(`${WEB_CHANNEL_ID}:${ivo.id}`, WEB_MESSAGES_PER_HOUR);
    }

    const refused = await send(ivo.headers, 'POST', '/messages', {
      json: { text: 'one more' },
    });
    assert.equal(refused.status, 429);
    assert.equal(typeof refused.body.error.details.retryAt, 'number');
  });

  it('refuses writes from a foreign or missing Origin', async () => {
    const owner = await signIn('Uma', { roles: ['owner'] });
    const { origin: _origin, ...bare } = owner.headers;

    for (const headers of [
      { ...owner.headers, origin: 'https://evil.example' },
      bare,
    ]) {
      const posted = await send(headers, 'POST', '/messages', {
        json: { text: 'hi' },
      });
      assert.equal(posted.status, 403);

      const uploaded = await send(headers, 'PUT', '/uploads', {
        raw: PNG,
        name: 'pixel.png',
      });
      assert.equal(uploaded.status, 403);
    }
  });

  it('checks who uploads before reading the body', async () => {
    const member = await signIn('Mo', { roles: ['member'] });
    const big = await d.daemon.server.app.inject({
      method: 'PUT',
      url: `${API}/uploads`,
      headers: {
        ...member.headers,
        'content-type': 'application/octet-stream',
        'content-length': String(64 * 1024 * 1024 * 1024),
      },
      payload: PNG,
    });
    assert.equal(big.statusCode, 403, 'refused before the size check');
  });

  it('deletes an upload taken off before sending, and only that', async () => {
    const owner = await signIn('Rui', { roles: ['owner'] });
    const other = await signIn('Sol', { roles: ['owner'] });
    const { upload, stored } = await uploadPng(owner, 'pixel.png');

    const theirs = await send(
      other.headers,
      'DELETE',
      `/uploads/${upload.body.id}`
    );
    assert.equal(theirs.status, 404);

    const removed = await send(
      owner.headers,
      'DELETE',
      `/uploads/${upload.body.id}`
    );
    assert.equal(removed.status, 204);
    const left = await d.services.webChat.pendingUploads(owner.id);
    assert.equal(left, 0);
    await assert.rejects(stat(stored.path), { code: 'ENOENT' });

    const sent = await send(owner.headers, 'PUT', '/uploads', {
      raw: PNG,
      name: 'pixel.png',
    });
    await send(owner.headers, 'POST', '/messages', {
      json: { text: 'Sent', uploads: [sent.body.id] },
    });
    const late = await send(
      owner.headers,
      'DELETE',
      `/uploads/${sent.body.id}`
    );
    assert.equal(late.status, 404, 'a sent file stays');
  });

  it('holds the waiting-files cap for uploads sent at once', async () => {
    const owner = await signIn('Vic', { roles: ['owner'] });
    const answers = await Promise.all(
      Array.from({ length: WEB_PENDING_UPLOADS + 10 }, () =>
        send(owner.headers, 'PUT', '/uploads', { raw: PNG, name: 'p.png' })
      )
    );
    const stored = answers.filter(answer => answer.status === 201).length;

    assert.ok(stored <= WEB_PENDING_UPLOADS, `stored ${stored}`);
    assert.ok(answers.some(answer => answer.status === 409));
    const waiting = await d.services.webChat.pendingUploads(owner.id);
    assert.ok(waiting <= WEB_PENDING_UPLOADS, `waiting ${waiting}`);

    const first = answers.find(answer => answer.status === 201);
    await send(owner.headers, 'DELETE', `/uploads/${first?.body.id}`);
    const next = await send(owner.headers, 'PUT', '/uploads', {
      raw: PNG,
      name: 'p.png',
    });
    assert.equal(next.status, 201, 'the slots of finished uploads are free');
  });

  it('leaves a channel saved with its id alone and stays off', () => {
    const app = { id: WEB_CHANNEL_ID, platform: 'slack' };
    const taken = /** @type {any} */ ({
      web: { enabled: true },
      channels: [app],
    });
    const ids = channelsWithWeb(taken).map(channel => channel.platform);
    assert.deepEqual(ids, ['slack'], 'the saved channel keeps running');
    assert.equal(webChatOn(taken), false);

    assert.match(
      String(validateMessagingSettings('messaging', taken)),
      /rename the channel, or turn the dashboard chat off/
    );
    assert.equal(
      validateMessagingSettings('messaging', {
        ...taken,
        web: { enabled: false },
        channels: [],
      }),
      undefined
    );

    const free = /** @type {any} */ ({ web: { enabled: true }, channels: [] });
    assert.deepEqual(
      channelsWithWeb(free).map(channel => channel.id),
      [WEB_CHANNEL_ID]
    );
  });

  it('reaches people with no other channel, after their chat apps', () => {
    const person = { id: 'pe_1', identities: { telegram: ['42'] } };
    assert.equal(identityOn(person, 'web'), 'pe_1');
    assert.equal(identityOn(person, 'telegram'), '42');
    assert.equal(identityOn(null, 'web'), null);
    const ids =
      module
        .hub()
        ?.runtimes()
        .map(runtime => runtime.id) ?? [];
    assert.equal(ids.at(-1), WEB_CHANNEL_ID);
  });

  it('keeps global approval details out of project-limited private chats', async () => {
    await d.services.projects.create({
      name: 'alpha',
      sourceKind: 'path',
      source: '/srv/alpha',
    });
    const limited = await signIn('Lia', {
      roles: ['approver'],
      permissions: { actions: ['ask', 'approve'], projects: ['alpha'] },
    });
    const group = await signIn('Gina', {
      roles: ['approver'],
      permissions: { actions: ['approve'], chats: ['group'] },
    });
    const channel = await signIn('Chan', {
      roles: ['approver'],
      permissions: { actions: ['approve'], channels: ['wa'] },
    });
    const owner = await signIn('Oli', { roles: ['owner'] });
    const approval = await d.services.approvals.create({
      kind: 'command',
      summary: 'private command',
      requestedBy: 'orchestrator',
    });
    await module.hub()?.notifyNow({
      kind: 'approval',
      ref: approval.ref,
      text: approval.summary,
      to: ['Lia', 'Oli', 'Gina', 'Chan'],
      dm: true,
    });
    for (const person of [group, channel]) {
      const messages = await d.services.webChat.list(person.id);
      assert.deepEqual(messages, []);
    }
    const mine = await d.services.webChat.list(limited.id);
    const theirs = await d.services.webChat.list(owner.id);
    assert.equal(theirs.length, 1);
    assert.deepEqual(mine, []);
    await send(limited.headers, 'POST', '/messages', {
      json: { text: `/approve ${approval.ref}` },
    });
    const reply = await threadUntil(
      limited.id,
      messages => messages.length > 1
    );
    assert.match(reply.at(-1).text, /no pending approval/);
  });

  it('sends chat events to their own person only, owners included', async () => {
    const owner = await signIn('Oscar', { roles: ['owner'] });
    const other = await signIn('Nina', { roles: ['member'] });
    /**
     * Opens the event stream as a session and collects what it says.
     *
     * @param {Record<string, string>} headers - The session's headers
     * @returns {Promise<{ text: () => string, close: () => void }>} The
     * collected text so far, and a way to stop
     */
    const listen = async headers => {
      const controller = new AbortController();
      const response = await d.httpFetch('/api/v1/events', {
        headers,
        signal: controller.signal,
      });
      let text = '';
      const reader = /** @type {ReadableStream<Uint8Array>} */ (
        response.body
      ).getReader();
      const decoder = new TextDecoder();

      void (async () => {
        try {
          for (;;) {
            const chunk = await reader.read();

            if (chunk.done) {
              return;
            }

            text += decoder.decode(chunk.value);
          }
        } catch {
          // Aborted.
        }
      })();

      return { text: () => text, close: () => controller.abort() };
    };

    const ownerStream = await listen(owner.headers);
    const otherStream = await listen(other.headers);

    await waitUntil(
      () =>
        ownerStream.text().includes(': connected') &&
        otherStream.text().includes(': connected')
    );
    await send(other.headers, 'POST', '/messages', { json: { text: 'hi' } });
    await waitUntil(() => otherStream.text().includes('webchat.message'));
    // The owner sees the inbound activity after the private chat notification.
    await waitUntil(() =>
      ownerStream.text().includes('event: messaging.inbound')
    );

    ownerStream.close();
    otherStream.close();
    assert.doesNotMatch(ownerStream.text(), /webchat/);
    assert.match(otherStream.text(), new RegExp(other.id));

    const recent = await d.services.eventsLog.recent({ limit: 100 });
    assert.ok(
      !recent.some(event => event.type.startsWith('webchat.')),
      'never written to the events log'
    );
  });
});

describe('dashboard chat with chat settings of a newer version', () => {
  it('is kept past the default retention, until the settings can be read', async () => {
    const chat = createMessagingModule({ intervals: { pruneMs: 10 } });
    await using daemon = await startTestDaemon({ modules: [chat] });
    await waitUntil(() => chat.hub() !== null);
    const { kv, people, settings, webChat } = daemon.services;
    const path = join(daemon.home, 'vespiary.db');
    /**
     * @param {string} sql - A statement to run past the services
     * @returns {Record<string, SQLOutputValue>[]}
     */
    const query = sql => {
      const db = new DatabaseSync(path, { timeout: SQLITE_BUSY_TIMEOUT_MS });
      try {
        return db.prepare(sql).all();
      } finally {
        db.close();
      }
    };
    /** Waits for a whole pruning pass that starts after this call. */
    const pruned = async () => {
      for (const id of ['r_1', 'r_2']) {
        await kv.set(REQUEST_MESSAGE_NAMESPACE, id, {});
        query(
          `UPDATE kv SET updated_at = 1 WHERE namespace = '${REQUEST_MESSAGE_NAMESPACE}'`
        );
        await waitUntil(async () => {
          const keys = await kv.keys(REQUEST_MESSAGE_NAMESPACE);
          return keys.length === 0;
        });
      }
    };
    storeNewerChat(path, { web: { retentionDays: 3650 } });
    settings.invalidate();
    await chat.hub()?.reconcile();
    const { id: personId } = await people.create({ name: 'Ana' });
    await webChat.append({
      personId,
      direction: 'in',
      kind: 'text',
      text: 'keep me',
    });
    query('UPDATE web_chat_messages SET created_at = 1');
    const messages = 'SELECT id FROM web_chat_messages';

    await pruned();
    assert.equal(query(messages).length, 1);

    await settings.update('messaging', {}, { replace: true });
    await pruned();
    assert.equal(query(messages).length, 0);
  });
});

/** Send an edit under the given session.
 * @returns {ReturnType<typeof send>} Response
 */
const change = (
  /** @type {Record<string,string>} */ headers,
  /** @type {object} */ json
) => send(headers, 'POST', '/conversations', { json });

describe('private conversations', () => {
  it('lists, switches, renames, clears and deletes only the selected chat', async () => {
    const { headers, id } = await signIn('Threads', { roles: ['member'] });
    await send(headers, 'POST', '/messages', { json: { text: '/help' } });
    await threadUntil(id, rows => rows.length === 2);
    const created = await change(headers, { action: 'create', title: 'Build' });
    assert.equal(created.status, 200);
    const conversationId = created.body.id;
    const path = `/messages?conversationId=${conversationId}`;
    const empty = await send(headers, 'GET', path);
    assert.deepEqual(empty.body.messages, []);
    assert.equal(empty.body.conversations.length, 2);
    await send(headers, 'POST', '/messages', {
      json: { conversationId, text: '/help' },
    });
    await threadUntil(id, rows => rows.length === 4);
    const page = await send(headers, 'GET', path);
    assert.equal(page.body.messages.length, 2);
    assert.equal(page.body.unread, 1);
    await send(headers, 'POST', '/read', {
      json: { conversationId, messageId: page.body.messages[1].id },
    });
    await change(headers, {
      action: 'rename',
      conversationId,
      title: 'Release',
    });
    /** @type {any[]} */
    const told = [];
    const stop = d.daemon.ctx.events.on('webchat.message', event =>
      told.push(event.data)
    );
    await change(headers, { action: 'clear', conversationId });
    stop();
    assert.deepEqual(told, [{ personId: id, conversationId }]);
    const cleared = await send(headers, 'GET', path);
    assert.deepEqual(cleared.body.messages, []);
    assert.ok(
      cleared.body.conversations.some(
        (/** @type {any} */ c) => c.title === 'Release'
      )
    );
    const original = await send(headers, 'GET', '/messages');
    assert.equal(original.body.messages.length, 2);
    assert.equal(original.body.unread, 1);
    await change(headers, { action: 'delete', conversationId });
    const gone = await send(headers, 'GET', path);
    assert.equal(gone.status, 404);
  });

  it('refuses another person even an owner, on every operation', async () => {
    const first = await signIn('Private', { roles: ['member'] });
    const { headers } = await signIn('Other chat owner', { roles: ['owner'] });
    const created = await change(first.headers, {
      action: 'create',
      title: 'Secret title',
    });
    const conversationId = created.body.id;
    assert.ok(conversationId);
    const list = await send(headers, 'GET', '/messages');
    assert.doesNotMatch(JSON.stringify(list.body), /Secret title/);
    const read = await send(
      headers,
      'GET',
      `/messages?conversationId=${conversationId}`
    );
    assert.equal(read.status, 404);
    for (const [path, json] of /** @type {[string,object][]} */ ([
      ['/messages', { text: 'hello' }],
      ['/read', { messageId: 12 }],
      ['/conversations', { action: 'rename', title: 'mine' }],
      ['/conversations', { action: 'clear' }],
      ['/conversations', { action: 'delete' }],
    ])) {
      const answer = await send(headers, 'POST', path, {
        json: { ...json, conversationId },
      });
      assert.equal(answer.status, 404);
    }
    const denied = await change({}, { action: 'create', title: 'unknown' });
    assert.equal(denied.status, 401);
  });

  it('keeps waiting and delayed replies in the originating conversation', async () => {
    const { id, headers } = await signIn('Delayed', { roles: ['member'] });
    const created = await change(headers, {
      action: 'create',
      title: 'Question',
    });
    const conversationId = created.body.id;
    assert.ok(conversationId);
    await send(headers, 'POST', '/messages', {
      json: { conversationId, text: 'How is it going?' },
    });
    const [asked] = await threadUntil(id, rows => rows[0]?.requestId);
    const main = await send(headers, 'GET', '/messages');
    assert.equal(main.body.waiting, null);
    const path = `/messages?conversationId=${conversationId}`;
    const waiting = await send(headers, 'GET', path);
    assert.equal(waiting.body.waiting.requestId, asked.requestId);
    await d.services.requests.reply(asked.requestId, 'On track', {
      by: 'orchestrator',
    });
    await module.hub()?.sweepReplies();
    await threadUntil(id, rows => rows.length === 2);
    const answered = await send(headers, 'GET', path);
    assert.equal(answered.body.messages[1].text, 'On track');
    await send(headers, 'POST', '/messages', { json: { text: 'New subject' } });
    const rows = await threadUntil(
      id,
      items => items.length === 3 && items[2].requestId
    );
    const unrelated = await d.services.requests.get(rows[2].requestId);
    assert.doesNotMatch(unrelated.text, /On track/);
  });
  it('takes a reply from the Requests page as the next message of its asker', async () => {
    const { id, headers } = await signIn('Page replier', { roles: ['owner'] });
    const created = await change(headers, { action: 'create', title: 'Docs' });
    const conversationId = created.body.id;
    await send(headers, 'POST', '/messages', {
      json: { conversationId, text: 'What is left?' },
    });
    const [asked] = await threadUntil(id, rows => rows[0]?.requestId);
    /** @type {any[]} */
    const told = [];
    const stop = d.daemon.ctx.events.on('webchat.message', event =>
      told.push(event.data)
    );

    const answer = await send(
      headers,
      'POST',
      `/api/v1/requests/${asked.requestId}/reply`,
      { json: { text: 'Only the docs' } }
    );
    await module.hub()?.sweepReplies();
    stop();

    assert.equal(answer.status, 201);
    assert.deepEqual(told, [{ personId: id }]);
    const path = `/messages?conversationId=${conversationId}`;
    const page = await send(headers, 'GET', path);
    assert.deepEqual(
      page.body.messages.map((/** @type {any} */ row) => [
        row.direction,
        row.text,
      ]),
      [
        ['in', 'What is left?'],
        ['in', 'Only the docs'],
      ]
    );
    assert.equal(page.body.waiting.requestId, asked.requestId);
    const request = await d.services.requests.get(asked.requestId);
    assert.equal(request.waitingOn, 'agent');
  });

  it('clears only dialogue, including file access, and keeps pending requests separate', async () => {
    const { id, headers } = await signIn('Clear history', { roles: ['owner'] });
    const file = await send(headers, 'PUT', '/uploads', {
      raw: PNG,
      name: 'photo.png',
    });
    assert.equal(file.status, 201);
    await send(headers, 'POST', '/messages', {
      json: { text: 'Please review', uploads: [file.body.id] },
    });
    const [asked] = await threadUntil(id, items => items[0]?.requestId);
    await d.services.webChat.append({
      personId: id,
      direction: 'out',
      kind: 'progress',
      text: 'Notice',
    });
    const result = await change(headers, {
      action: 'clear',
      conversationId: 'main',
    });
    assert.equal(result.status, 200);
    const pending = await d.services.requests.get(asked.requestId);
    assert.equal(pending.status, 'open');
    await d.services.requests.reply(asked.requestId, 'Arrived later', {
      by: 'orchestrator',
    });
    await module.hub()?.sweepReplies();
    const page = await send(headers, 'GET', '/messages');
    assert.deepEqual(page.body.messages, []);
    const notices = await d.services.webChat.notices(id);
    assert.ok(notices.some(item => item.text === 'Notice'));
    const gone = await send(headers, 'GET', `/uploads/${file.body.id}`);
    assert.equal(gone.status, 404);
  });
});
