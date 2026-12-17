import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';

import { createOrchestratorModule } from '../index.mjs';
import {
  createFakeProvider,
  createFakeTmux,
  DIALOG_PANE,
} from './fixtures/fakes.mjs';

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
    assert.equal(tmux.state.pane, 'Claude\n\n> \n');
    assert.equal(paneBody.text, 'Claude\n\n>', 'trailing whitespace trimmed');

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
    const start = await daemon.httpFetch('/api/v1/orchestrator/start', {
      method: 'POST',
      token: observerToken,
    });
    assert.equal(start.status, 403);
  });
});
