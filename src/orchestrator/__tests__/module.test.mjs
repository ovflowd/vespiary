import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { parseSse } from '#cli/sse.mjs';
import { validateProviderRoles } from '#providers/roles.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createOrchestratorModule } from '../index.mjs';
import { addInstancePatch } from '../instances.mjs';
import { patchOrchestrators } from '../routes.mjs';
import { trackTmuxSessions } from './delivery-helpers.mjs';
import {
  createFakeProvider,
  createFakeTmux,
  DIALOG_PANE,
} from './fixtures/fakes.mjs';

/** @import { SettingsEntry } from '#services/types.d.ts' */

describe('orchestrator module routes', () => {
  /** @type {Awaited<ReturnType<typeof startTestDaemon>>} */
  let daemon;
  const tmux = createFakeTmux();
  const provider = createFakeProvider();
  /** @type {string} */
  let observerToken;

  before(async () => {
    daemon = await startTestDaemon({
      modules: [
        createOrchestratorModule({
          tmux,
          getProvider: () => provider,
          sleep: async () => {},
          tickMs: 0,
          env: { PATH: '/usr/bin:/bin', HOME: '/home/test' },
        }),
      ],
    });
    const created = await daemon.services.tokens.create({
      label: 'viewer',
      role: 'observer',
    });
    observerToken = created.token;
  });

  after(async () => {
    await daemon.stop();
  });

  /**
   * @param {string} path
   * @param {unknown} [body]
   * @returns {Promise<Response>}
   */
  const post = (path, body = {}) =>
    daemon.adminFetch(`/api/v1${path}`, { method: 'POST', body });

  it('reports a stopped orchestrator with the attach target before any session', async () => {
    const response = await daemon.adminFetch('/api/v1/orchestrator/status');
    assert.equal(response.status, 200);
    /** @type {any} */
    const status = await response.json();
    assert.equal(status.state, 'stopped');
    assert.equal(status.leader, true);
    assert.equal(status.provider, 'claude');
    assert.deepEqual(status.attach, {
      socket: 'vespiary-test',
      session: 'orch-test',
    });
  });

  it('starts, nudges, shows the pane, stops and restarts, auditing each action', async () => {
    const started = await post('/orchestrator/start');
    assert.equal(started.status, 200);
    /** @type {any} */
    const startedBody = await started.json();
    assert.equal(startedBody.state, 'starting');
    assert.equal(tmux.sessions.length, 1);

    const nudged = await post('/orchestrator/nudge', {
      text: 'check the release branch',
    });
    assert.equal(nudged.status, 200);
    const nudgedBody = await nudged.json();
    assert.deepEqual(nudgedBody, { ok: true });
    assert.ok(
      tmux.typed.some(
        entry =>
          typeof entry === 'string' &&
          entry.endsWith('check the release branch')
      )
    );

    const pane = await daemon.adminFetch('/api/v1/orchestrator/pane?lines=20');
    /** @type {any} */
    const paneBody = await pane.json();
    assert.equal(paneBody.mode, 'tmux');
    assert.equal(paneBody.columns, 132);
    assert.equal(paneBody.height, 40);
    assert.match(tmux.state.pane, /check the release branch/);
    assert.equal(
      paneBody.text,
      tmux.state.pane.trimEnd(),
      'trailing whitespace trimmed'
    );

    const rule = '─'.repeat(40);
    tmux.state.pane = `⏺ Hi.\n\n${rule}\n❯ \n${rule}\n  ? for shortcuts\n`;
    const chat = await daemon.adminFetch('/api/v1/orchestrator/pane?view=chat');
    /** @type {any} */
    const chatBody = await chat.json();
    assert.equal(chatBody.text, '⏺ Hi.');
    tmux.state.pane = 'Claude\n\n> \n';

    const stopped = await post('/orchestrator/stop');
    /** @type {any} */
    const stoppedBody = await stopped.json();
    assert.equal(stoppedBody.state, 'stopped');
    assert.equal(stoppedBody.stoppedManually, true);

    const restarted = await post('/orchestrator/restart');
    /** @type {any} */
    const restartedBody = await restarted.json();
    assert.equal(restartedBody.state, 'starting');
    assert.equal(tmux.sessions.length, 2);

    const audits = await daemon.services.audit.list({});
    const actions = audits
      .map(entry => entry.action)
      .filter(action => action.startsWith('orchestrator.'));
    assert.deepEqual(actions.toSorted(), [
      'orchestrator.nudge',
      'orchestrator.restart',
      'orchestrator.start',
      'orchestrator.stop',
    ]);
  });

  it('masks manual and CLI snapshots at both route prefixes', async () => {
    const original = tmux.state.pane;
    tmux.state.pane = "--password hunter42\nTOKEN='first\nsecond'";
    try {
      for (const prefix of ['orchestrator', 'orchestrators/main']) {
        const response = await daemon.adminFetch(`/api/v1/${prefix}/pane`);
        assert.equal(response.status, 200);
        const body = await response.text();
        assert.match(body, /\[redacted\]/);
        assert.doesNotMatch(body, /hunter42|first|second/);
      }
    } finally {
      tmux.state.pane = original;
    }
  });

  it('streams masked ANSI output and only replaces the changed tail', async () => {
    const { token, id } = await daemon.services.tokens.create({
      label: 'pane',
      role: 'admin',
    });
    const original = tmux.state.pane;
    tmux.state.pane = '\x1b[32mClaude\x1b[0m\nTOKEN=hidden';
    const controller = new AbortController();
    try {
      const response = await daemon.httpFetch(
        '/api/v1/orchestrators/main/pane/stream',
        {
          token,
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(6000),
          ]),
        }
      );
      assert.equal(response.status, 200);
      assert.ok(response.body);
      const events = parseSse(response.body);
      const first = await events.next();
      assert.deepEqual(JSON.parse(first.value.data), {
        mode: 'tmux',
        columns: 132,
        height: 40,
        keep: 0,
        lines: ['\x1b[32mClaude\x1b[0m', 'TOKEN=[redacted]'],
      });
      tmux.state.pane = '\x1b[32mClaude\x1b[0m\nReady';
      const next = await events.next();
      assert.deepEqual(JSON.parse(next.value.data), {
        mode: 'tmux',
        columns: 132,
        height: 40,
        keep: 1,
        lines: ['Ready'],
      });
      await daemon.services.tokens.revoke(id);
      tmux.state.pane = 'after revocation';
      const closed = await events.next();
      assert.equal(closed.done, true);
    } finally {
      controller.abort();
      tmux.state.pane = original;
    }
  });

  it('shares the per-principal limit across pane route prefixes', async () => {
    const { token } = await daemon.services.tokens.create({
      label: 'consoles',
      role: 'admin',
    });
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(6000),
    ]);
    try {
      for (const prefix of [
        'orchestrator',
        'orchestrators/main',
        'orchestrator',
      ]) {
        const response = await daemon.httpFetch(
          `/api/v1/${prefix}/pane/stream`,
          { token, signal }
        );
        assert.equal(response.status, 200);
      }
      const refused = await daemon.httpFetch(
        '/api/v1/orchestrators/main/pane/stream',
        { token, signal }
      );
      assert.equal(refused.status, 429);
      const message = await refused.text();
      assert.match(message, /Too many live console streams/);
    } finally {
      controller.abort();
    }
  });

  it('refuses to type into a dialog and validates the body', async () => {
    tmux.state.pane = DIALOG_PANE;
    const blocked = await post('/orchestrator/nudge', {});
    assert.equal(blocked.status, 409);
    tmux.state.pane = '> \n';
    const invalid = await post('/orchestrator/nudge', {
      text: 'x',
      extra: true,
    });
    assert.equal(invalid.status, 400);
    const badLines = await daemon.adminFetch(
      '/api/v1/orchestrator/pane?lines=0'
    );
    assert.equal(badLines.status, 400);
    const badView = await daemon.adminFetch(
      '/api/v1/orchestrator/pane?view=tui'
    );
    assert.equal(badView.status, 400);
  });

  it('lets an admin identify and drop a queued message without exposing its contents', async () => {
    tmux.state.pane = 'working\n* Thinking (esc to interrupt)\n';
    const sent = await post('/orchestrator/nudge', { text: 'private text' });
    assert.equal(sent.status, 200);
    const { messageId } = /** @type {any} */ (await sent.json());
    const list = await daemon.adminFetch('/api/v1/orchestrators/main/messages');
    const data = await list.text();
    assert.doesNotMatch(data, /private text/u);
    assert.deepEqual(
      JSON.parse(data).messages.map((/** @type {any} */ item) => [
        item.id,
        item.state,
      ]),
      [[messageId, 'queued']]
    );
    const invalid = await post('/orchestrator/messages/drop', {
      messageId: 'guard',
    });
    assert.equal(invalid.status, 400);
    const drop = await post('/orchestrators/main/messages/drop', { messageId });
    assert.equal(drop.status, 200);
    const missing = await post('/orchestrator/messages/drop', { messageId });
    assert.equal(missing.status, 404);
    const empty = await daemon.adminFetch('/api/v1/orchestrator/messages');
    const body = await empty.json();
    assert.deepEqual(body, { messages: [] });
    tmux.state.pane = '> \n';
  });

  it('lets observers read the status but not act or see the pane', async () => {
    const status = await daemon.httpFetch('/api/v1/orchestrator/status', {
      token: observerToken,
    });
    assert.equal(status.status, 200);
    const pane = await daemon.httpFetch('/api/v1/orchestrator/pane', {
      token: observerToken,
    });
    assert.equal(pane.status, 403);
    const stream = await daemon.httpFetch('/api/v1/orchestrator/pane/stream', {
      token: observerToken,
    });
    assert.equal(stream.status, 403);
    const start = await daemon.httpFetch('/api/v1/orchestrator/start', {
      method: 'POST',
      token: observerToken,
    });
    assert.equal(start.status, 403);
    const list = await daemon.httpFetch('/api/v1/orchestrator/messages', {
      token: observerToken,
    });
    assert.equal(list.status, 403);
    const drop = await daemon.httpFetch('/api/v1/orchestrator/messages/drop', {
      method: 'POST',
      token: observerToken,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messageId: 'guard' }),
    });
    assert.equal(drop.status, 403);
  });
});

describe('orchestrators routes', () => {
  /** @type {Awaited<ReturnType<typeof startTestDaemon>>} */
  let daemon;
  /** @type {Map<string, ReturnType<typeof createFakeTmux>>} */
  const sessions = new Map();
  const provider = createFakeProvider();

  before(async () => {
    daemon = await startTestDaemon({
      modules: [
        createOrchestratorModule({
          createTmux: trackTmuxSessions(sessions),
          getProvider: () => provider,
          sleep: async () => {},
          tickMs: 0,
          env: { PATH: '/usr/bin:/bin', HOME: '/home/test' },
        }),
      ],
    });
  });

  after(async () => {
    await daemon.stop();
  });

  /**
   * @param {string} method
   * @param {string} path
   * @param {unknown} [body]
   * @returns {Promise<{status: number, json: ReturnType<typeof JSON.parse>}>}
   */
  const call = async (method, path, body) => {
    const response = await daemon.adminFetch(`/api/v1${path}`, {
      method,
      ...(body === undefined ? {} : { body }),
    });
    /** @type {any} */
    const json = await response.json();
    return { status: response.status, json };
  };

  it('adds, lists, changes, drives and removes an orchestrator', async () => {
    const added = await call('POST', '/orchestrators', {
      id: 'second',
      provider: 'codex',
      model: 'gpt-5',
    });
    assert.equal(added.status, 200);
    assert.equal(added.json.id, 'second');
    assert.equal(added.json.provider, 'codex');

    const duplicate = await call('POST', '/orchestrators', { id: 'second' });
    assert.equal(duplicate.status, 409);
    const reserved = await call('POST', '/orchestrators', { id: 'main' });
    assert.equal(reserved.status, 400);

    await waitUntil(
      async () => {
        const { json } = await call('GET', '/orchestrators');
        return json.orchestrators.length === 2 && json.orchestrators[1].active;
      },
      { what: 'second running' }
    );
    const listed = await call('GET', '/orchestrators');
    assert.equal(listed.json.routing, 'least-loaded');
    assert.deepEqual(
      listed.json.orchestrators.map((/** @type {any} */ item) => item.id),
      ['main', 'second']
    );

    const changed = await call('PATCH', '/orchestrators/second', {
      provider: 'claude',
      model: null,
    });
    assert.equal(changed.status, 200);
    const section = await daemon.services.settings.get('orchestrator');
    assert.deepEqual(section.instances, [
      {
        id: 'second',
        provider: 'claude',
        model: null,
        account: null,
        mode: 'tmux',
        enabled: true,
      },
    ]);
    const mainChanged = await call('PATCH', '/orchestrators/main', {
      enabled: false,
      fallbacks: ['grok'],
    });
    assert.equal(mainChanged.status, 200);
    assert.deepEqual(mainChanged.json.configured.fallbacks, ['grok']);
    const afterMain = await daemon.services.settings.get('orchestrator');
    assert.equal(afterMain.enabled, false);
    const unknown = await call('PATCH', '/orchestrators/main', {
      fallbacks: ['gemini'],
    });
    assert.equal(unknown.status, 400);
    const usual = await call('PATCH', '/orchestrators/main', {
      fallbacks: null,
    });
    assert.equal(usual.json.configured.fallbacks, undefined);

    const started = await call('POST', '/orchestrators/second/start', {});
    assert.equal(started.status, 200);
    assert.equal(started.json.id, 'second');
    assert.equal(
      sessions.get('vespiary-orchestrator-second')?.sessions.length,
      1
    );
    const status = await call('GET', '/orchestrators/second/status');
    assert.deepEqual(status.json.attach, {
      socket: 'vespiary-test',
      session: 'vespiary-orchestrator-second',
    });
    const pane = await call('GET', '/orchestrators/second/pane');
    assert.equal(pane.json.mode, 'tmux');
    const nudged = await call('POST', '/orchestrators/second/nudge', {
      text: 'hello',
    });
    assert.equal(nudged.status, 200);
    const stopped = await call('POST', '/orchestrators/second/stop', {});
    assert.equal(stopped.json.stoppedManually, true);
    const restarted = await call('POST', '/orchestrators/second/restart', {});
    assert.equal(restarted.json.state, 'starting');

    const missing = await call('GET', '/orchestrators/nope/status');
    assert.equal(missing.status, 404);
    const mainGone = await call('DELETE', '/orchestrators/main');
    assert.equal(mainGone.status, 409);
    const removed = await call('DELETE', '/orchestrators/second');
    assert.deepEqual(removed.json, { ok: true });
    await waitUntil(
      () => sessions.get('vespiary-orchestrator-second')?.state.alive === false,
      { what: 'the session ended' }
    );

    const audits = await daemon.services.audit.list({});
    const actions = new Set(audits.map(entry => entry.action));
    for (const action of [
      'orchestrator.add',
      'orchestrator.update',
      'orchestrator.remove',
    ]) {
      assert.ok(actions.has(action), action);
    }
  });

  it('keeps an orchestrator added while another add was in flight', async () => {
    const { settings } = daemon.services;
    let raced = false;
    const racing = {
      ...settings,
      /**
       * @param {string} section
       * @returns {Promise<SettingsEntry>}
       */
      async entry(section) {
        const current = await settings.entry(section);
        if (!raced) {
          raced = true;
          await settings.update('orchestrator', {
            instances: [{ id: 'racer', provider: 'codex' }],
          });
        }
        return current;
      },
    };
    const ctx = /** @type {any} */ ({
      services: { ...daemon.services, settings: racing },
    });
    await patchOrchestrators(
      ctx,
      section => addInstancePatch(section, { id: 'mine', provider: 'codex' }),
      'test'
    );
    const section = await settings.get('orchestrator');
    assert.deepEqual(
      section.instances.map((/** @type {any} */ item) => item.id),
      ['racer', 'mine']
    );
    await settings.update('orchestrator', { instances: [] });
  });

  it('refuses an orchestrator whose provider cannot orchestrate', async t => {
    const unregister = daemon.services.settings.registerValidator(
      (section, _value, all) => validateProviderRoles(section, all)
    );
    t.after(unregister);
    const refused = await call('POST', '/orchestrators', {
      id: 'search',
      provider: 'perplexity',
      model: 'sonar-pro',
    });
    assert.equal(refused.status, 400);
    assert.match(
      refused.json.error.message,
      /orchestrator\.instances\[search\]/
    );
    const section = await daemon.services.settings.get('orchestrator');
    assert.deepEqual(section.instances, []);
  });

  it('drops the board section of one removed through the settings', async () => {
    await daemon.services.settings.update('orchestrator', {
      instances: [{ id: 'gone', provider: 'codex' }],
    });
    await daemon.services.board.set(
      'main here',
      { by: 'test' },
      { section: 'main' }
    );
    await daemon.services.board.set(
      'gone here',
      { by: 'test' },
      { section: 'gone' }
    );
    await daemon.services.settings.update('orchestrator', { instances: [] });
    await waitUntil(
      async () => {
        const board = await daemon.services.board.get();
        return board.text === 'main here';
      },
      { what: 'the section dropped' }
    );
  });
});
