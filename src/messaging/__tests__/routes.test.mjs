import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createMessagingModule } from '../index.mjs';
import { createPlatform as createMemoryPlatform } from '../platforms/memory.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { MemoryPlatform } from '../platforms/memory.mjs' */
/** @import { PlatformOptions } from '../types.d.ts' */

const API = '/api/v1/messaging';

describe('messaging routes', () => {
  /** @type {TestDaemon} */
  let d;
  /** @type {ReturnType<typeof createMessagingModule>} */
  let module;
  /** @type {Map<string, MemoryPlatform>} */
  const platforms = new Map();

  /**
   * @param {string} path
   * @param {{ method?: string, body?: unknown }} [init]
   */
  const call = async (path, init = {}) => {
    const response = await d.adminFetch(`${API}${path}`, init);
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };

  /** @param {string} id @param {string} status */
  const statusIs = async (id, status) => {
    await waitUntil(() => module.hub()?.runtime(id)?.status.status === status);
  };

  /** @param {PlatformOptions} options */
  const factory = options => {
    const platform = createMemoryPlatform(options);
    platforms.set(options.channel.id, platform);
    return platform;
  };

  before(async () => {
    module = createMessagingModule({
      factories: {
        whatsapp: factory,
        telegram: factory,
        discord: factory,
        slack: factory,
      },
      intervals: {
        outboxMs: 3_600_000,
        repliesMs: 3_600_000,
        briefMs: 3_600_000,
        batchMs: 3_600_000,
        superviseMs: 3_600_000,
      },
    });
    d = await startTestDaemon({ modules: [module] });
    await waitUntil(() => module.hub() !== null);
  });

  after(async () => {
    await d.stop();
  });

  it('lists the platforms with the secrets each needs', async () => {
    const { status, body } = await call('/platforms');
    assert.equal(status, 200);
    const slack = body.platforms.find(
      (/** @type {any} */ item) => item.platform === 'slack'
    );
    assert.deepEqual(slack.secrets, ['botToken', 'appToken']);
  });

  it('refuses a channel without its required secrets', async () => {
    const { status, body } = await call('/channels', {
      method: 'POST',
      body: { platform: 'telegram' },
    });
    assert.equal(status, 400);
    assert.match(JSON.stringify(body), /botToken/);
  });

  it('adds a channel, stores its token as a secret and connects it', async () => {
    const created = await call('/channels', {
      method: 'POST',
      body: {
        platform: 'telegram',
        label: 'Team',
        secrets: { botToken: '123:plain' },
      },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.id, 'telegram');
    assert.match(created.body.secrets.botToken, /^secret:/);
    await statusIs('telegram', 'connected');
    const listed = await call('/channels');
    assert.equal(listed.body.channels[0].status, 'connected');
    assert.doesNotMatch(JSON.stringify(listed.body), /123:plain/);
    const second = await call('/channels', {
      method: 'POST',
      body: { platform: 'telegram', secrets: { botToken: 'x' } },
    });
    assert.equal(second.body.id, 'telegram-2');
    const duplicate = await call('/channels', {
      method: 'POST',
      body: {
        id: 'telegram',
        platform: 'telegram',
        secrets: { botToken: 'x' },
      },
    });
    assert.equal(duplicate.status, 409);
  });

  it('sets the group, sends a test message and lists groups and members', async () => {
    const username = await call('/channels/telegram/group', {
      method: 'POST',
      body: { group: '@publicgroup' },
    });
    assert.equal(
      username.status,
      400,
      'updates carry numeric chat ids, so an @username would never match'
    );
    const group = await call('/channels/telegram/group', {
      method: 'POST',
      body: { group: '-100123' },
    });
    assert.equal(group.status, 200);
    assert.equal(group.body.group, '-100123');
    await waitUntil(
      () => module.hub()?.runtime('telegram')?.config.group === '-100123'
    );
    const test = await call('/channels/telegram/test', {
      method: 'POST',
      body: { text: 'hello from the CLI' },
    });
    assert.equal(test.status, 200);
    const sent = platforms.get('telegram')?.memory.sent.at(-1);
    assert.ok(sent?.type === 'group');
    assert.match(sent.text, /hello from the CLI/);
    const groups = await call('/channels/telegram/groups');
    assert.equal(groups.body.groups[0].id, '-100123');
    const members = await call('/channels/telegram/members');
    assert.deepEqual(members.body, { members: [] });
  });

  it('updates channel flags and secrets with PATCH, reconnecting on secret changes', async () => {
    const previous = platforms.get('telegram');
    const patched = await call('/channels/telegram', {
      method: 'PATCH',
      body: { progress: false, label: 'Ops', secrets: { botToken: '456:new' } },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.progress, false);
    await waitUntil(() => platforms.get('telegram') !== previous);
    await statusIs('telegram', 'connected');
    const one = await call('/channels/telegram');
    assert.equal(one.body.label, 'Ops');
    const audit = await d.services.audit.list({ limit: 50 });
    const entry = audit.find(
      item => item.action === 'messaging.channel.update'
    );
    assert.deepEqual(entry?.data.replacedKeys, ['botToken']);
    assert.doesNotMatch(JSON.stringify(entry), /456:new/);
  });

  it('disconnects and reconnects a channel on request', async () => {
    const down = await call('/channels/telegram/disconnect', {
      method: 'POST',
    });
    assert.equal(down.body.status, 'stopped');
    assert.equal(down.body.manualDown, true);
    const up = await call('/channels/telegram/connect', { method: 'POST' });
    assert.equal(up.status, 200);
    await statusIs('telegram', 'connected');
  });

  it('pairs a channel and renders its QR code for the dashboard and the terminal', async () => {
    await call('/channels', {
      method: 'POST',
      body: { id: 'wa', platform: 'whatsapp', options: { needsPairing: true } },
    });
    await statusIs('wa', 'needs_pairing');
    const paired = await call('/channels/wa/pair', {
      method: 'POST',
      body: { format: 'svg' },
    });
    assert.equal(paired.status, 200);
    assert.match(paired.body.qr, /^memory-qr-/);
    assert.match(paired.body.svg, /^<svg/);
    const terminal = await call('/channels/wa/qr?format=terminal');
    assert.equal(terminal.body.qr, paired.body.qr);
    assert.ok(terminal.body.terminal.length > 100);
    platforms.get('wa')?.memory.completePairing();
    await statusIs('wa', 'connected');
    const raw = await call('/channels/wa/qr');
    assert.equal(raw.body.qr, null);
    const logout = await call('/channels/wa/logout', { method: 'POST' });
    assert.equal(logout.body.status, 'needs_pairing');
  });

  it('answers 404 for unknown channels and 409 for live operations on disabled ones', async () => {
    const response = await d.adminFetch(`${API}/channels/nope/status`);
    assert.equal(response.status, 404);
    await call('/channels/telegram-2', {
      method: 'PATCH',
      body: { enabled: false },
    });
    await waitUntil(() => module.hub()?.runtime('telegram-2') === null);
    const status = await call('/channels/telegram-2/status');
    assert.equal(status.body.status, 'disabled');
    const test = await call('/channels/telegram-2/test', {
      method: 'POST',
      body: {},
    });
    assert.equal(test.status, 409);
  });

  it('deletes a channel and its stored session', async () => {
    await d.services.kv.set('messaging:wa', 'wa:creds', 'x');
    const removed = await call('/channels/wa', { method: 'DELETE' });
    assert.equal(removed.status, 204);
    const keys = await d.services.kv.keys('messaging:wa');
    assert.deepEqual(keys, []);
    await waitUntil(() => module.hub()?.runtime('wa') === null);
  });

  it('takes notifications from the orchestrator but not from observers', async () => {
    const orchestrator = await d.services.tokens.create({
      label: 'orch',
      role: 'orchestrator',
    });
    const observer = await d.services.tokens.create({
      label: 'watch',
      role: 'observer',
    });
    const ok = await d.httpFetch(`${API}/notify`, {
      method: 'POST',
      token: orchestrator.token,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'info', text: 'build is green' }),
    });
    assert.equal(ok.status, 202);
    const refused = await d.httpFetch(`${API}/notify`, {
      method: 'POST',
      token: observer.token,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'info', text: 'x' }),
    });
    assert.equal(refused.status, 403);
    const invalid = await call('/notify', {
      method: 'POST',
      body: { kind: 'shout', text: 'x' },
    });
    assert.equal(invalid.status, 400);
    for (const body of [
      { kind: 'approval', text: 'Docs typo fix OK?' },
      { kind: 'info', text: 'Docs typo fix OK?', ref: 'K7Q2' },
    ]) {
      const forged = await d.httpFetch(`${API}/notify`, {
        method: 'POST',
        token: orchestrator.token,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(forged.status, 400);
    }
    await module.hub()?.drainOutbox();
    const sent = platforms.get('telegram')?.memory.sent.at(-1);
    assert.ok(sent?.type === 'group');
    assert.match(sent.text, /build is green/);
  });

  it('previews and sends the daily brief', async () => {
    const preview = await call('/brief');
    assert.equal(preview.status, 200);
    assert.match(preview.body.text, /\*\*Orchestrator\*\*/);
    const sent = await call('/brief', { method: 'POST' });
    assert.equal(sent.status, 202);
    assert.match(sent.body.id, /^mo_/);
  });
});
