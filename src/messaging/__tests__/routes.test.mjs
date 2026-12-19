import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createIntegrationsModule } from '#integrations/index.mjs';
import { ownerPost, startTestDaemon } from '#test/daemon.mjs';
import { acknowledge } from '#test/terms.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createMessagingModule } from '../index.mjs';
import { createPlatform as createMemoryPlatform } from '../platforms/memory.mjs';
import { describeChannel } from '../routes/channel-store.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { MemoryPlatform } from '../platforms/memory.mjs' */
/** @import { PlatformOptions, ReportedChannelView } from '../types.d.ts' */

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

  it('counts the built-in channel before any app is configured', async () => {
    const listed = await call('/channels');
    assert.deepEqual(
      listed.body.channels.map(
        (/** @type {any} */ channel) => channel.platform
      ),
      ['web']
    );
  });

  it('refuses a channel without its required secrets', async () => {
    const review = await acknowledge(d, 'telegram');
    const { status, body } = await call('/channels', {
      method: 'POST',
      body: {
        ...review,
        platform: 'telegram',
      },
    });
    assert.equal(status, 400);
    assert.match(JSON.stringify(body), /botToken/);
  });

  it('adds a channel, stores its token as a secret and connects it', async () => {
    const review = await acknowledge(d, 'telegram');
    const created = await call('/channels', {
      method: 'POST',
      body: {
        ...review,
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
    const secondReview = await acknowledge(d, 'telegram');
    const second = await call('/channels', {
      method: 'POST',
      body: {
        ...secondReview,
        platform: 'telegram',
        secrets: { botToken: 'x' },
      },
    });
    assert.equal(second.body.id, 'telegram-2');
    const duplicateReview = await acknowledge(d, 'telegram');
    const duplicate = await call('/channels', {
      method: 'POST',
      body: {
        ...duplicateReview,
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

  it('lets an owner approve their agent token’s requests in chat', async () => {
    const owner = await d.services.people.create({
      name: 'Owner',
      roles: ['owner'],
      identities: { telegram: ['42'] },
    });
    const post = await ownerPost(d, owner.id);
    const issued = await post('/tokens', { role: 'agent', label: 'worker' });
    assert.equal(issued.status, 201);
    const asked = await d.httpFetch('/api/v1/approvals', {
      token: issued.body.token,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'deploy', summary: 'Deploy' }),
    });
    assert.equal(asked.status, 201);
    const { ref } = await asked.json();
    const platform = platforms.get('telegram');
    assert.ok(platform);
    platform.memory.receive({ from: '42', text: `yes ${ref}` });
    await waitUntil(async () => {
      const current = await d.services.approvals.get(ref);
      return current.state === 'approved';
    });
  });

  it("looks up the names behind a person's identities with the connected bots", async () => {
    const person = await d.services.people.create({
      name: 'Nia',
      identities: { telegram: ['99'], slack: ['U9'] },
    });
    const response = await d.adminFetch('/api/v1/people/identity-names', {
      method: 'POST',
      body: { person: person.id, force: true },
    });
    assert.equal(response.status, 200);
    const counts = await response.json();
    assert.deepEqual(
      counts,
      { looked: 1, learned: 0 },
      'Telegram is connected, Slack is not'
    );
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
    const review = await acknowledge(d, 'whatsapp');
    await call('/channels', {
      method: 'POST',
      body: {
        ...review,
        id: 'wa',
        platform: 'whatsapp',
        options: { needsPairing: true },
      },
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

  it('refuses what a channel cannot do in its state, saying what to do first', async () => {
    const view = await call('/channels/wa/status');
    assert.equal(view.body.status, 'needs_pairing');
    assert.equal(view.body.reason, 'logged_out');
    assert.equal(view.body.linked, false);
    for (const [method, path] of [
      ['GET', '/channels/wa/groups'],
      ['GET', '/channels/wa/members'],
      ['POST', '/channels/wa/test'],
    ]) {
      const refused = await call(path, {
        method,
        body: method === 'POST' ? {} : undefined,
      });
      assert.equal(refused.status, 409, path);
      assert.equal(
        refused.body.error.message,
        'messaging channel wa is not paired: pair it first (`vespiary messaging pair wa`)'
      );
    }
    const unlink = await call('/channels/wa/logout', { method: 'POST' });
    assert.equal(unlink.status, 409);
    const tokenPair = await call('/channels/telegram/pair', {
      method: 'POST',
      body: {},
    });
    assert.equal(tokenPair.status, 400);
    assert.match(tokenPair.body.error.message, /connect with a token/);

    await call('/channels/wa/pair', { method: 'POST', body: {} });
    platforms.get('wa')?.memory.completePairing();
    await statusIs('wa', 'connected');
    const linked = await call('/channels/wa/status');
    assert.equal(linked.body.linked, true);
    const again = await call('/channels/wa/pair', { method: 'POST', body: {} });
    assert.equal(again.status, 409);
    assert.match(again.body.error.message, /wa is already paired/);
    const noGroup = await call('/channels/wa/test', {
      method: 'POST',
      body: {},
    });
    assert.equal(noGroup.status, 409);
    assert.match(noGroup.body.error.message, /wa has no group yet/);

    await call('/channels/telegram/disconnect', { method: 'POST' });
    const down = await call('/channels/telegram/test', {
      method: 'POST',
      body: {},
    });
    assert.equal(down.status, 409);
    assert.match(down.body.error.message, /disconnected: connect it first/);
    await call('/channels/telegram/connect', { method: 'POST' });
    await statusIs('telegram', 'connected');
  });

  it('answers 503 while a channel connects or after an error, since waiting helps', async () => {
    const telegram = platforms.get('telegram')?.memory;
    telegram?.setStatus('connecting');
    await statusIs('telegram', 'connecting');
    const connecting = await call('/channels/telegram/groups');
    assert.equal(connecting.status, 503);
    assert.match(
      connecting.body.error.message,
      /telegram is still connecting: try again in a moment/
    );
    telegram?.setStatus('error', 'getMe: 502 Bad Gateway');
    await statusIs('telegram', 'error');
    const failed = await call('/channels/telegram/test', {
      method: 'POST',
      body: {},
    });
    assert.equal(failed.status, 503);
    assert.match(
      failed.body.error.message,
      /telegram is in error \(getMe: 502 Bad Gateway\): reconnect it/
    );
    telegram?.setStatus('connected');
    await statusIs('telegram', 'connected');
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

/**
 * A route context on a node that does not lead, whose leader last reported
 * `data`.
 *
 * @param {Record<string, unknown>} data
 */
const reported = data =>
  /** @type {any} */ ({
    currentHub: () => null,
    services: {
      eventsLog: { latest: async () => ({ at: 5, nodeId: 'n1', data }) },
    },
  });

describe('a channel as a node that does not lead sees it', () => {
  const config = {
    id: 'wa',
    platform: /** @type {const} */ ('whatsapp'),
    label: 'Team',
    enabled: true,
    group: null,
    progress: true,
    commands: true,
    dm: true,
    secrets: {},
    options: {},
  };

  it("takes the reason and the linked device from the leader's last report", async () => {
    const described = await describeChannel(
      reported({ status: 'error', reason: 'credentials', linked: true }),
      config
    );
    const view = /** @type {ReportedChannelView} */ (described);
    assert.deepEqual(
      [view.status, view.reason, view.linked, view.reportedBy],
      ['error', 'credentials', true, 'n1']
    );
    const odd = await describeChannel(
      reported({ status: 'connecting', reason: 'bored', linked: 'yes' }),
      config
    );
    assert.deepEqual([odd.reason, odd.linked], [null, null]);
  });
});

it('starts a seeded channel only after review without delaying daemon startup', async () => {
  const messaging = createMessagingModule({
    factories: { whatsapp: createMemoryPlatform },
  });
  await using daemon = await startTestDaemon({
    modules: [messaging, createIntegrationsModule()],
    seed: {
      people: [],
      accounts: [],
      projects: [],
      settings: {
        messaging: { channels: [{ platform: 'whatsapp', id: 'legacy' }] },
      },
    },
  });
  const hub = messaging.hub();
  assert.ok(hub);
  await hub.reconcile();
  assert.equal(hub.runtime('legacy'), null);
  const body = await acknowledge(daemon, 'whatsapp');
  const response = await daemon.adminFetch(
    '/api/v1/integrations/chat:legacy/terms',
    {
      method: 'POST',
      body,
    }
  );
  assert.equal(response.status, 200);
  await waitUntil(() => Boolean(hub.runtime('legacy')));
});
