import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { readyForUse } from '#services/terms.mjs';
import { expectJson, startTestDaemon } from '#test/daemon.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { startFakeGithub } from '#test/fake-github.mjs';
import {
  createFakeRemote,
  FAKE_HOST_KEY,
  FAKE_PRIVATE_KEY,
} from '#test/remote.mjs';
import { acknowledge, reviewedAccount } from '#test/terms.mjs';

import { createIntegrationsModule } from '../index.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let d;
/** @type {Awaited<ReturnType<typeof createFakeRemote>>} */
let remote;
/** @type {Awaited<ReturnType<typeof startFakeGithub>>} */
let github;
/** @type {string[]} */
const sent = [];
let leading = true;

/** A hub that records test messages, as the leader's would send them. */
const hub = {
  /**
   * @param {string} id
   * @returns {Promise<{ ok: boolean; messageId: string; }>}
   */
  async test(id) {
    sent.push(id);

    return { ok: true, messageId: 'm1' };
  },
};

const host = createFakeHost({
  'GET https://gitea.example.com/api/v1/user': { body: { login: 'me' } },
  'GET https://gitea.example.com/api/v1/repos/me/site': {
    body: { permissions: { push: true } },
  },
  'GET http://127.0.0.1:8080/v1/models': {
    body: { data: [{ id: 'mlx-community/Qwen' }] },
  },
  'GET http://127.0.0.1:11434/api/tags': {
    body: { models: [{ name: 'qwen3-coder:30b' }] },
  },
});

/**
 * Lists the integrations of a group, by id.
 *
 * @param {string} [group] - The group
 * @returns {Promise<Map<string, any>>} The integrations
 */
const listed = async group => {
  const response = await d.adminFetch(
    `/api/v1/integrations${group ? `?group=${group}` : ''}`
  );
  const body = await expectJson(response, 200);

  return new Map(
    body.integrations.map((/** @type {any} */ item) => [item.id, item])
  );
};

/**
 * Tests an integration.
 *
 * @param {string} id - The integration
 * @param {number} [status] - The status the answer must have
 * @returns {Promise<any>} The outcome
 */
const runTest = async (id, status = 200) => {
  const response = await d.adminFetch(
    `/api/v1/integrations/${encodeURIComponent(id)}/test`,
    { method: 'POST', body: {} }
  );

  return expectJson(response, status);
};

/**
 * Removes an integration.
 *
 * @param {string} id - The integration
 * @param {{ force?: boolean, status?: number }} [options] - `?force=1`, and
 * the status the answer must have
 * @returns {Promise<any>} The answer
 */
const remove = async (id, options = {}) => {
  const response = await d.adminFetch(
    `/api/v1/integrations/${encodeURIComponent(id)}${options.force ? '?force=1' : ''}`,
    { method: 'DELETE' }
  );

  return expectJson(response, options.status ?? 200);
};

before(async () => {
  remote = await createFakeRemote();
  github = await startFakeGithub();
  github.repos['acme/api'] = { private: true, visibility: 'private' };
  d = await startTestDaemon({
    modules: [
      createIntegrationsModule({
        fetch: /** @type {typeof fetch} */ (
          /** @type {unknown} */ (host.fetch)
        ),
        github: { fetch, apiUrl: github.url, webUrl: github.url },
        hub: () => (leading ? /** @type {any} */ (hub) : null),
        sourceTools: remote.tools,
      }),
    ],
  });
  await d.services.nodes.register({
    id: 'n_ci',
    name: 'ci',
    role: 'standalone',
    version: '0',
  });
});

after(async () => {
  await d.stop();
  await github.close();
  await remote[Symbol.asyncDispose]();
});

describe('integrations', () => {
  /** @type {Record<string, any>} */
  const made = {};

  it('lists every group from the services that own them', async () => {
    made.claude = await reviewedAccount(d.services, {
      provider: 'claude',
      label: 'team',
      authKind: 'api_key',
      secret: 'sk-ant-api03-test',
    });
    made.codex = await d.services.accounts.create({
      provider: 'codex',
      label: 'night',
      authKind: 'cli_login',
    });
    await d.services.settings.update('orchestrator', {
      account: made.claude.id,
    });
    await d.services.settings.update('providers', {
      ollama: { model: 'ollama/qwen3-coder:30b' },
    });
    made.tea = await d.services.git.createAccount({
      label: 'tea',
      host: 'gitea.example.com',
      hostType: 'gitea',
      method: 'token',
      secret: 'x',
    });
    made.gh = await d.services.git.createAccount({
      label: 'gh',
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: 'github_pat_11AAAAAAAAAAAAAAAAAAAAAAAAAA',
    });
    made.project = await d.services.projects.create({
      name: 'site',
      sourceKind: 'git',
      source: 'https://gitea.example.com/me/site.git',
    });
    await d.services.git.setMapping(made.project.id, {
      accountId: made.tea.id,
    });
    made.profile = await d.services.git.createProfile({
      name: 'bot',
      userName: 'Bot',
      userEmail: 'bot@example.com',
      accountId: made.tea.id,
    });
    made.pool = await d.services.runners.addPool({
      node: 'n_ci',
      kind: 'github',
      name: 'ci',
      instances: 1,
      options: { scope: 'repo:acme/api', account: made.gh.id },
    });
    made.remote = await d.services.fileRemotes.create({
      name: 'web',
      kind: 'sftp',
      host: 'files.example',
      user: 'deploy',
      privateKey: FAKE_PRIVATE_KEY,
    });
    await d.services.settings.update('messaging', {
      channels: [{ id: 'tg', platform: 'telegram', label: 'Team chat' }],
    });

    const all = await listed();
    const claude = all.get(`agent:${made.claude.id}`);
    assert.equal(claude.kind, 'claude');
    assert.equal(claude.status, 'untested');
    assert.deepEqual(
      claude.users.map((/** @type {any} */ user) => user.id),
      ['main']
    );
    assert.equal(all.get(`agent:${made.codex.id}`).signIn, true);
    assert.equal(claude.signIn, false);
    assert.doesNotMatch(all.get('agent:ollama').detail, /qwen3-coder/);
    assert.equal(all.has('agent:mlx'), false, 'an unused runtime is not shown');
    const tea = all.get(`git:${made.tea.id}`);
    assert.equal(tea.kind, 'gitea');
    assert.deepEqual(
      tea.users.map((/** @type {any} */ user) => user.kind).toSorted(),
      ['profile', 'project']
    );
    assert.deepEqual(
      all
        .get(`git:${made.gh.id}`)
        .users.map((/** @type {any} */ user) => user.kind),
      ['runner-pool']
    );
    assert.equal(all.get(`ci:${made.pool.id}`).status, 'disabled');
    const web = all.get(`file:${made.remote.id}`);
    assert.equal(web.status, 'needs_setup', 'a pin is a step, not an error');
    assert.match(
      web.detail,
      /host key not pinned yet: `vespiary integrations pin file:web`/
    );
    assert.equal(all.get('chat:tg').name, 'Team chat');
    assert.doesNotMatch(
      JSON.stringify([...all.values()]),
      /sk-ant|github_pat|PRIVATE/
    );

    const git = await listed('git');
    assert.deepEqual(
      [...git.values()].map(item => item.group),
      ['git', 'git']
    );
  });

  it('includes every pending connection once even on a one-item inbox page', async () => {
    const all = await listed();
    for (const item of all.values()) {
      await readyForUse(d.services.kv, item.kind, item.ref);
    }
    const response = await d.adminFetch('/api/v1/notifications?limit=1');
    const page = await expectJson(response, 200);
    assert.equal(page.items.length, 1);
    assert.deepEqual(
      page.reviews
        .map((/** @type {{id:string}} */ review) => review.id)
        .toSorted(),
      [...all.values()]
        .filter(item => !item.acceptance)
        .map(item => item.id.replace(/^ci:/, 'runner:'))
        .toSorted()
    );
    assert.doesNotMatch(
      JSON.stringify(page.reviews),
      /sk-ant|github_pat|PRIVATE|challengeId/
    );
    const token = await d.services.tokens.create({
      label: 'automation',
      role: 'admin',
    });
    const bearer = await d.httpFetch('/api/v1/notifications', {
      token: token.token,
    });
    const hidden = await expectJson(bearer, 200);
    assert.deepEqual(hidden.reviews, []);
    assert.ok(
      hidden.items.every(
        (/** @type {{kind:string}} */ row) => row.kind !== 'terms'
      )
    );
  });

  it('finds one by id or name, and refuses a malformed id', async () => {
    const found = await d.adminFetch('/api/v1/integrations/git:tea');
    const byName = await expectJson(found, 200);
    assert.equal(byName.ref, made.tea.id);
    const unknown = await d.adminFetch('/api/v1/integrations/git:nope');
    await expectJson(unknown, 404);
    const malformed = await d.adminFetch('/api/v1/integrations/tea');
    await expectJson(malformed, 400);
  });

  it('lists the kinds and the command that adds each', async () => {
    const response = await d.adminFetch('/api/v1/integrations/kinds');
    const body = await expectJson(response, 200);
    const kinds = new Map(
      body.kinds.map((/** @type {any} */ kind) => [kind.kind, kind])
    );
    assert.deepEqual(kinds.get('github').argv, ['git', 'accounts', 'add']);
    assert.equal(kinds.get('sftp').defaults['--kind'], 'sftp');
    assert.equal(kinds.get('github-actions').group, 'ci');
    assert.equal(kinds.get('telegram').group, 'chat');
    assert.match(kinds.get('ollama').add, /providers\.ollama\.model/);
    assert.equal(kinds.get('perplexity').signIn, false);
    assert.equal(
      kinds.get('perplexity').add,
      'vespiary accounts add perplexity --api-key -'
    );
  });

  it("runs each group's own test and keeps the outcome", async () => {
    let accepted = true;
    d.services.accounts.registerTester('claude', async () =>
      accepted
        ? { ok: true }
        : { ok: false, status: 401, detail: 'invalid x-api-key' }
    );
    const ok = await runTest(`agent:${made.claude.id}`);
    assert.equal(ok.ok, true);
    assert.equal(ok.integration.status, 'ok');
    accepted = false;
    const bad = await runTest(`agent:${made.claude.id}`);
    assert.equal(bad.ok, false);
    assert.equal(bad.integration.status, 'failing');
    assert.equal(bad.integration.lastErrorClass, 'auth');
    assert.match(bad.integration.detail, /invalid x-api-key/);

    const ollama = await runTest('agent:ollama');
    assert.equal(ollama.ok, true, ollama.detail);
    await d.services.settings.update('providers', {
      ollama: { model: 'llama3' },
    });
    const missing = await runTest('agent:ollama');
    assert.match(missing.detail, /no model llama3/);

    await d.services.settings.update('providers', {
      ollama: { preferredModels: ['qwen3-coder:30b'] },
      mlx: { model: 'missing', preferredModels: ['mlx-community/Qwen'] },
    });
    for (const id of ['ollama', 'mlx']) {
      const result = await runTest(`agent:${id}`);
      assert.equal(result.ok, true, result.detail);
    }
    await d.services.settings.update('providers', {
      ollama: { model: 'llama3' },
      mlx: { model: null },
    });
    const replaced = await runTest('agent:ollama');
    assert.match(replaced.detail, /no model llama3/);

    const tea = await runTest('git:tea');
    assert.equal(tea.ok, true, tea.detail);
    assert.equal(tea.integration.status, 'ok');

    const pool = await runTest('ci:ci');
    assert.equal(pool.ok, true, pool.detail);

    const unpinned = await runTest('file:web');
    assert.equal(unpinned.ok, false);
    await d.services.fileRemotes.pin('web', {
      key: {
        type: 'ssh-ed25519',
        key: String(FAKE_HOST_KEY.split(' ')[1]),
        fingerprint: 'SHA256:fake',
      },
      by: 'test',
    });
    const pinned = await runTest('file:web');
    assert.equal(pinned.ok, true, pinned.detail);
    assert.equal(pinned.integration.status, 'ok');

    const chat = await runTest('chat:tg');
    assert.equal(chat.ok, true);
    assert.deepEqual(sent, ['tg']);
    leading = false;
    const elsewhere = await runTest('chat:tg', 503);
    assert.match(elsewhere.error.message, /cluster leader/);
    leading = true;
    const kept = await listed('chat');
    assert.equal(
      kept.get('chat:tg').status,
      'ok',
      'a test elsewhere is not kept'
    );

    const audit = await d.services.audit.list({ action: 'integration.test' });
    assert.ok(audit.length >= 8);
  });

  it('refuses to remove what is in use, and --force detaches what it can', async () => {
    const refused = await remove('git:tea', { status: 409 });
    assert.equal(refused.error.details.code, 'INTEGRATION_IN_USE');
    assert.match(refused.error.message, /--force detaches them/);

    const fixed = await remove('git:gh', { force: true, status: 409 });
    assert.match(fixed.error.message, /runner pool ci.*cannot detach/);

    await remove('ci:ci');
    const gone = await d.services.runners.listPools();
    assert.equal(gone.length, 0);

    const detached = await remove('git:tea', { force: true });
    assert.equal(detached.detached.length, 2);
    const mapping = await d.services.git.getMapping(made.project.id);
    assert.equal(mapping?.accountId, null);
    const profile = await d.services.git.getProfile(made.profile.id);
    assert.equal(profile.accountId, null);
    await remove('git:gh');

    await remove(`agent:${made.claude.id}`, { status: 409 });
    await remove(`agent:${made.claude.id}`, { force: true });
    const orchestrator = await d.services.settings.get('orchestrator');
    assert.equal(orchestrator.account, null);

    const runtime = await remove('agent:ollama', { status: 400 });
    assert.match(runtime.error.message, /providers\.ollama\.enabled false/);

    await remove('chat:tg');
    const messaging = await d.services.settings.get('messaging');
    assert.deepEqual(messaging.channels, []);

    await remove('file:web');
    const left = await listed();
    assert.deepEqual([...left.keys()].toSorted(), [
      `agent:${made.codex.id}`,
      'agent:ollama',
    ]);
  });

  it('refuses a name that fits several, and takes it after its kind', async () => {
    const claude = await d.services.accounts.create({
      provider: 'claude',
      label: 'default',
      authKind: 'api_key',
      secret: 'sk-ant-api03-one',
    });
    const codex = await d.services.accounts.create({
      provider: 'codex',
      label: 'default',
      authKind: 'api_key',
      secret: 'sk-proj-two',
    });

    const shown = await d.adminFetch('/api/v1/integrations/agent:default');
    const ambiguous = await expectJson(shown, 409);
    assert.equal(ambiguous.error.details.code, 'INTEGRATION_AMBIGUOUS');
    assert.deepEqual(ambiguous.error.details.ids.toSorted(), [
      `agent:${claude.id}`,
      `agent:${codex.id}`,
    ]);
    assert.match(ambiguous.error.message, /claude\/default.*codex\/default/);
    await remove('agent:default', { status: 409 });
    const tested = await runTest('agent:default', 409);
    assert.equal(tested.error.details.code, 'INTEGRATION_AMBIGUOUS');
    const both = await d.services.accounts.list();
    assert.equal(
      both.filter(account => account.label === 'default').length,
      2,
      'nothing was removed'
    );

    const byKind = await d.adminFetch(
      `/api/v1/integrations/${encodeURIComponent('agent:codex/default')}`
    );
    const found = await expectJson(byKind, 200);
    assert.equal(found.ref, codex.id);
    assert.equal(found.stamp, undefined, 'the stamp stays inside');

    await remove('agent:claude/default');
    const left = await d.services.accounts.list();
    assert.deepEqual(
      left
        .filter(account => account.label === 'default')
        .map(account => account.provider),
      ['codex']
    );
    const [audited] = await d.services.audit.list({
      action: 'account.delete',
    });
    assert.equal(audited?.target, claude.id);
    assert.deepEqual(audited?.data, {
      integration: `agent:${claude.id}`,
      kind: 'claude',
      name: 'default',
      force: false,
      detached: [],
    });
    await remove(`agent:${codex.id}`);
  });

  it('forgets a test once what it checked changed', async () => {
    d.services.accounts.registerTester('claude', async () => ({ ok: true }));
    const account = await reviewedAccount(d.services, {
      provider: 'claude',
      label: 'rotating',
      authKind: 'api_key',
      secret: 'sk-ant-api03-old',
    });
    const id = `agent:${account.id}`;
    const passed = await runTest(id);
    assert.equal(passed.integration.status, 'ok');
    await d.services.accounts.update(account.id, {
      secret: 'sk-ant-api03-new',
    });
    const rotated = await listed('agent');
    assert.equal(rotated.get(id).status, 'untested', 'a new key is untested');
    assert.equal(rotated.get(id).checkedAt, null);
    await remove(id);

    await d.services.settings.update('providers', {
      ollama: { model: 'ollama/qwen3-coder:30b' },
    });
    const ollama = await runTest('agent:ollama');
    assert.equal(ollama.integration.status, 'ok', ollama.detail);
    await d.services.settings.update('providers', {
      ollama: { model: 'llama3' },
    });
    const switched = await listed('agent');
    assert.equal(switched.get('agent:ollama').status, 'untested');

    /** @type {any} */
    const channel = {
      id: 'again',
      platform: 'telegram',
      secrets: { BOT_TOKEN: '123:abc' },
    };
    await d.services.settings.update('messaging', { channels: [channel] });
    const chat = await runTest('chat:again');
    assert.equal(chat.integration.status, 'ok');
    // Removed the way `messaging rm` does, which leaves the umbrella's test.
    await d.services.settings.update('messaging', { channels: [] });
    await d.services.settings.update('messaging', { channels: [channel] });
    const remade = await listed('chat');
    assert.equal(
      remade.get('chat:again').status,
      'untested',
      'a channel made again under the same id is untested'
    );
    await remove('chat:again');

    const site = await d.services.fileRemotes.create({
      name: 'mirror',
      kind: 'sftp',
      host: 'files.example',
      user: 'deploy',
      privateKey: FAKE_PRIVATE_KEY,
    });
    const key = {
      type: 'ssh-ed25519',
      key: String(FAKE_HOST_KEY.split(' ')[1]),
      fingerprint: 'SHA256:fake',
    };
    await d.services.fileRemotes.pin('mirror', { key, by: 'test' });
    const reached = await runTest(`file:${site.id}`);
    assert.equal(reached.integration.status, 'ok', reached.detail);
    // updatedAt has millisecond steps: a pin in the same one changes nothing.
    await sleep(5);
    await d.services.fileRemotes.pin('mirror', { key, by: 'test' });
    const repinned = await listed('file');
    assert.equal(repinned.get(`file:${site.id}`).status, 'untested');

    await runTest(`file:${site.id}`);
    await sleep(5);
    await d.services.eventsLog.append('alert', {
      subject: { kind: 'file-remote', id: site.id },
      data: {
        level: 'error',
        kind: 'integration.host_key_changed',
        text: 'The SSH host key of mirror no longer matches its pin.',
      },
    });
    const changed = await listed('file');
    assert.equal(changed.get(`file:${site.id}`).status, 'failing');
    assert.match(changed.get(`file:${site.id}`).detail, /no longer matches/);
    await sleep(5);
    const back = await runTest(`file:${site.id}`);
    assert.equal(back.integration.status, 'ok', 'a later test wins');
    await remove(`file:${site.id}`);
  });

  it('tells a step left to do from an error', async () => {
    await d.services.settings.update('messaging', {
      channels: [
        { id: 'wa', platform: 'whatsapp' },
        { id: 'gone', platform: 'whatsapp' },
        { id: 'tg2', platform: 'telegram', group: '-100' },
        { id: 'nogroup', platform: 'telegram' },
        { id: 'broken', platform: 'telegram', group: '-100' },
      ],
    });
    /**
     * Reports a channel's state, as the leader does.
     *
     * @param {string} id - The channel
     * @param {string} status - Its state
     * @param {string | null} [detail] - Its detail
     * @returns {Promise<VespiaryEvent>}
     */
    const report = (id, status, detail = null) =>
      d.services.eventsLog.append('messaging.status', {
        subject: { kind: 'channel', id },
        data: { channelId: id, status, detail },
      });
    await report('wa', 'needs_pairing', 'no phone linked yet');
    await report('gone', 'needs_pairing', 'logged out by WhatsApp; pair again');
    await report('tg2', 'connected');
    await report('nogroup', 'connected');
    await report('broken', 'error', 'the bot token was refused');
    const chat = await listed('chat');
    const statusOf = (/** @type {string} */ id) =>
      chat.get(`chat:${id}`).status;
    assert.equal(statusOf('wa'), 'needs_pairing');
    assert.equal(
      chat.get('chat:wa').detail,
      'no group yet · no phone linked yet'
    );
    assert.equal(statusOf('gone'), 'needs_pairing');
    assert.match(chat.get('chat:gone').detail, /logged out by WhatsApp/);
    assert.equal(statusOf('tg2'), 'ok');
    assert.doesNotMatch(chat.get('chat:tg2').detail ?? '', /-100/);
    assert.equal(
      statusOf('nogroup'),
      'needs_setup',
      'its group is left to pick'
    );
    assert.equal(statusOf('broken'), 'failing', 'an error stays an error');
    assert.match(chat.get('chat:broken').detail, /token was refused/);
    await d.services.settings.update('messaging', { channels: [] });

    const pool = await d.services.runners.addPool({
      node: 'n_ci',
      kind: 'github',
      name: 'fresh',
      instances: 1,
      options: { scope: 'repo:acme/api' },
    });
    await d.services.runners.setDesired(pool.id, { desired: 'running' });
    const poolStatus = async (/** @type {string} */ state) => {
      await d.services.runners.recordStatus(
        { ...pool, desired: 'running' },
        { state },
        []
      );
      const ci = await listed('ci');

      return ci.get(`ci:${pool.id}`);
    };
    const fresh = await poolStatus('not-installed');
    assert.match(fresh.detail, /· 1 runner on ci ·/);
    assert.equal(fresh.status, 'needs_setup');
    assert.match(fresh.detail, /`vespiary install runners --kind github`/);
    const failed = await poolStatus('failed');
    assert.equal(failed.status, 'failing');
    const degraded = await poolStatus('degraded');
    assert.equal(degraded.status, 'failing');
    await d.services.runners.setDesired(pool.id, { desired: 'stopped' });
    await d.services.runners.recordStatus(pool, { state: 'stopped' }, []);
    await d.services.runners.removePool(pool.id);
  });

  it('lets readers list, without runner pools, but not test or remove', async () => {
    const tea = await d.services.git.createAccount({
      label: 'tea2',
      host: 'gitea.example.com',
      hostType: 'gitea',
      method: 'token',
      secret: 'x',
    });
    const pool = await d.services.runners.addPool({
      node: 'n_ci',
      kind: 'github',
      name: 'ci2',
      instances: 1,
      options: { scope: 'repo:acme/api', account: tea.id },
    });
    const token = await d.services.tokens.create({
      role: 'observer',
      label: 'watch',
    });
    const read = await d.httpFetch('/api/v1/integrations', {
      token: token.token,
    });
    const body = await expectJson(read, 200);
    const seen = new Map(
      body.integrations.map((/** @type {any} */ item) => [item.id, item])
    );
    assert.equal(seen.has(`ci:${pool.id}`), false);
    assert.equal(seen.get(`git:${tea.id}`).usedBy, 1);
    assert.deepEqual(seen.get(`git:${tea.id}`).users, []);
    const hidden = await d.httpFetch(`/api/v1/integrations/ci:${pool.id}`, {
      token: token.token,
    });
    assert.equal(hidden.status, 404);
    const admin = await listed('ci');
    assert.equal(admin.has(`ci:${pool.id}`), true);
    const tested = await d.httpFetch(
      `/api/v1/integrations/${encodeURIComponent('agent:ollama')}/test`,
      { method: 'POST', token: token.token }
    );
    assert.equal(tested.status, 403);
  });
  it("lists a project that falls back to its host's default account, without it stopping the removal", async () => {
    const fallback = await d.services.git.createAccount({
      label: 'forge',
      host: 'forge.example.org',
      hostType: 'gitea',
      method: 'token',
      secret: 'x',
      isDefault: true,
    });
    const project = await d.services.projects.create({
      name: 'docs-site',
      sourceKind: 'git',
      source: 'git@forge.example.org:acme/docs.git',
    });

    const git = await listed('git');
    assert.equal(git.get(`git:${fallback.id}`).usedBy, 1);
    assert.deepEqual(
      git
        .get(`git:${fallback.id}`)
        .users.map((/** @type {any} */ user) => user.name),
      ['docs-site']
    );

    const removed = await remove(`git:${fallback.id}`);
    assert.deepEqual(removed.detached, []);
    await d.services.projects.remove(project.id);
  });
});

it('keeps grandfathered accounts usable and asks again after the terms version changes', async () => {
  const account = await d.services.accounts.create({
    provider: 'codex',
    label: 'legacy',
    authKind: 'cli_login',
  });
  const id = `agent:${account.id}`;
  /**
   * The bell uses the same receipt as the integration card.
   *
   * @returns {Promise<boolean>}
   */
  const pending = async () => {
    const response = await d.adminFetch('/api/v1/notifications?limit=1');
    const page = await expectJson(response, 200);
    return page.reviews.some(
      (/** @type {{id:string}} */ review) => review.id === id
    );
  };
  const initial = await pending();
  assert.equal(initial, false);
  const old = await listed('agent');
  assert.equal(old.get(id).acceptance, null);
  await assert.rejects(
    d.services.accounts.pick('codex', { pinned: account.id }),
    /terms acknowledgement/
  );
  const requested = await pending();
  assert.ok(requested);
  const path = `/api/v1/integrations/${id}/terms`;
  const review = await acknowledge(d, 'codex');
  const stale = await d.adminFetch(path, {
    method: 'POST',
    body: { ...review, termsVersion: 'old' },
  });
  assert.equal(stale.status, 409);
  const submit = () => d.adminFetch(path, { method: 'POST', body: review });
  const results = await Promise.all([submit(), submit()]);
  assert.deepEqual(results.map(r => r.status).toSorted(), [200, 409]);
  const replay = await submit();
  assert.equal(replay.status, 409);
  const error = await replay.json();
  assert.equal(
    /** @type {any} */ (error).error.message,
    'this acknowledgement was already used'
  );
  const audits = await d.services.audit.list({ action: 'integration.terms' });
  assert.equal(
    audits.filter(entry => entry.data.challengeId === review.challengeId)
      .length,
    1
  );
  const current = await listed('agent');
  const receipt = current.get(id).acceptance;
  assert.equal(receipt.kind, 'codex');
  const cleared = await pending();
  assert.equal(cleared, false);
  await d.services.kv.set('integration.terms', `codex:${account.id}`, {
    ...receipt,
    version: 'old',
  });
  const renewed = await listed('agent');
  assert.equal(renewed.get(id).acceptance, null);
  const dormant = await pending();
  assert.equal(dormant, false);
  await assert.rejects(
    d.services.accounts.pick('codex', { pinned: account.id }),
    /terms acknowledgement/
  );
  const changed = await pending();
  assert.ok(changed);
});

it('rolls back Disconnect and forced detachment when its audit write fails', async t => {
  await using daemon = await startTestDaemon({
    modules: [createIntegrationsModule()],
  });
  const { accounts, settings, audit } = daemon.services;
  const account = await accounts.create({
    provider: 'claude',
    label: 'rollback',
    authKind: 'api_key',
    secret: 'sk-test',
  });
  const { record } = audit;
  t.mock.method(
    audit,
    'record',
    async (/** @type {Parameters<typeof record>[0]} */ entry) => {
      if (entry.action === 'account.delete') {
        throw new Error('audit unavailable');
      }
      return record(entry);
    }
  );
  const path = `/api/v1/integrations/agent:${account.id}`;
  const response = await daemon.adminFetch(path, { method: 'DELETE' });
  assert.equal(response.status, 500);
  const remaining = await accounts.list();
  assert.ok(remaining.some(item => item.id === account.id));

  await settings.update('orchestrator', { account: account.id });
  const forced = await daemon.adminFetch(`${path}?force=1`, {
    method: 'DELETE',
  });
  assert.equal(forced.status, 500);
  const orchestrator = await settings.get('orchestrator');
  assert.equal(orchestrator.account, account.id);
  const history = await audit.list({
    area: 'integrations',
    action: 'account.delete',
  });
  assert.deepEqual(history, []);
});
