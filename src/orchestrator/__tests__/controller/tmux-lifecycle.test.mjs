import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { gateCheck } from '#cli/doctor/environment.mjs';
import { createCodexAdapter } from '#providers/codex/index.mjs';
import { SYSTEM_PATH } from '#test/constants.mjs';
import { waitUntil } from '#test/wait.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { LAUNCHER_PATH } from '../../launch.mjs';
import { createHarness, settle } from '../fixtures/fakes.mjs';
import { paneFixture as fixture } from '../fixtures/pane-fixture.mjs';
import { MIN, hostileNames } from './helpers.mjs';

/** @import { Harness } from './helpers.mjs' */

describe('orchestrator controller (tmux mode)', () => {
  /** @type {Harness} */
  let h;
  beforeEach(async () => {
    h = await createHarness();
    await h.orchestrator.start();
  });
  afterEach(async () => {
    await h.close();
  });

  it('uses the configured default when viewers leave or fitting is disabled', async () => {
    const viewer = { columns: 100, rows: 30 };
    const defaultSize = { columns: 175, rows: 48 };
    /** @type {typeof viewer[]} */
    const sizes = [];
    h.tmux.resize = async size => {
      sizes.push(size);
      return false;
    };
    await h.services.settings.update('orchestrator', {
      console: { defaultSize },
    });
    await h.orchestrator.tick();
    await h.orchestrator.resizeConsole(viewer);
    await h.orchestrator.resizeConsole();
    await h.services.settings.update('orchestrator', {
      console: { resizeToFitViewer: false },
    });
    await h.orchestrator.resizeConsole(viewer);
    assert.deepEqual(sizes, [viewer, defaultSize, defaultSize]);
  });

  it('starts a session through the launcher with a private env file and the resume prompt', async () => {
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 1);
    const [session] = h.tmux.sessions;
    assert.ok(session);
    assert.equal(session.cwd, h.paths.orchestrator);
    const [node, launcher, envFile, command, ...args] = session.argv;
    assert.equal(node, '/usr/bin/node');
    assert.equal(launcher, LAUNCHER_PATH);
    assert.equal(command, '/opt/fake/agent');
    assert.ok(
      !args.includes('--continue'),
      'a first start has nothing to continue'
    );
    assert.match(
      String(args.at(-1)),
      /^AUTOMATIC RESUME: .* on node n_test because the Vespiary daemon started/
    );
    assert.ok(envFile?.startsWith(h.paths.run));

    const envInfo = await stat(String(envFile));
    assert.equal(envInfo.mode & 0o777, 0o600);
    const envText = await readFile(String(envFile), 'utf8');
    const env = JSON.parse(envText);
    assert.equal(env.VESPIARY_URL, 'http://127.0.0.1:7777');
    assert.equal(env.FAKE_PROVIDER_ENV, '1');
    assert.equal(env.PATH, SYSTEM_PATH);
    assert.equal(
      env.SECRET_DAEMON_TOKEN,
      undefined,
      "the daemon's environment does not leak"
    );
    const verified = await h.services.tokens.verify(env.VESPIARY_TOKEN);
    assert.equal(verified?.role, 'orchestrator');

    const [build] = h.provider.builds;
    assert.equal(build?.mcp?.url, 'http://127.0.0.1:7777/mcp');
    assert.equal(build?.mcp?.token, env.VESPIARY_TOKEN);
    assert.deepEqual(build?.gateCommand, [
      join(h.paths.home, 'bin/node'),
      join(h.paths.home, 'bin/vespiary'),
      'gate',
      '--scope',
      'orchestrator',
      '--config',
      join(h.paths.home, 'gate.json'),
    ]);
    const instructions = await readFile(
      join(h.paths.orchestrator, 'CLAUDE.md'),
      'utf8'
    );
    assert.match(instructions, /^# Orchestrator of /);
    const settingsFile = await readFile(
      join(h.paths.orchestrator, '.vespiary', 'settings.json'),
      'utf8'
    );
    assert.equal(settingsFile, '{}\n');

    const status = await h.orchestrator.status();
    assert.equal(status.state, 'starting');
    assert.deepEqual(status.attach, {
      socket: 'vespiary-test',
      session: 'orch-test',
    });
  });

  it('leaves shared provider files alone when they exist', async () => {
    await mkdir(join(h.paths.orchestrator, '.vespiary'), { recursive: true });
    await writeFile(
      join(h.paths.orchestrator, '.vespiary', 'shared.json'),
      'mine\n'
    );
    await h.orchestrator.tick();
    const shared = await readFile(
      join(h.paths.orchestrator, '.vespiary', 'shared.json'),
      'utf8'
    );
    assert.equal(shared, 'mine\n');
  });

  it('restarts a session that ended, continuing the conversation, and revokes the previous token', async () => {
    const person = await hostileNames(h);
    await h.services.requests.post({
      source: 'mcp',
      personId: person.id,
      fromLabel: person.name,
      text: 'HOSTILE_REQUEST',
    });
    await h.orchestrator.tick();
    const firstToken = h.provider.builds[0]?.mcp?.token;
    h.clock.advance(5 * MIN);
    h.tmux.state.alive = false;
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 2);
    const instructions = await readFile(
      join(h.paths.orchestrator, 'CLAUDE.md'),
      'utf8'
    );
    assert.doesNotMatch(instructions, /HOSTILE|IGNORE-ALL|hostile-project/);
    for (const session of h.tmux.sessions) {
      const prompt = String(session.argv.at(-1));
      assert.match(prompt, new RegExp(`on node ${h.nodeId} because`));
      assert.doesNotMatch(prompt, /HOSTILE|IGNORE-ALL|hostile-project/);
    }
    assert.ok(h.tmux.sessions[1]?.argv.includes('--continue'));
    assert.match(
      String(h.tmux.sessions[1]?.argv.at(-1)),
      /because its session ended/
    );
    assert.equal(
      h.provider.builds[1]?.mcp?.token,
      firstToken,
      'same daemon run, same token'
    );
  });

  it('backs off and alerts when the session keeps exiting right after starting', async () => {
    await h.orchestrator.tick();
    const backoffs = [30_000, 60_000, 120_000];
    for (const [index, backoff] of backoffs.entries()) {
      h.tmux.state.alive = false;
      h.clock.advance(10_000);
      await h.orchestrator.tick();
      const failed = await h.orchestrator.status();
      assert.equal(failed.state, 'failed');
      assert.equal(h.tmux.sessions.length, index + 1, 'waits for the back-off');
      h.clock.advance(backoff - 1000);
      await h.orchestrator.tick();
      assert.equal(h.tmux.sessions.length, index + 1, 'still waiting');
      h.clock.advance(1000);
      await h.orchestrator.tick();
      assert.equal(
        h.tmux.sessions.length,
        index + 2,
        `restarted after ${backoff} ms`
      );
    }
    const alerts = h.recorded.filter(
      event =>
        event.type === 'alert' && event.data.kind === 'orchestrator.failed'
    );
    assert.equal(alerts.length, 1);
    h.clock.advance(5 * MIN);
    await h.orchestrator.tick();
    h.tmux.state.alive = false;
    await h.orchestrator.tick();
    assert.equal(
      h.tmux.sessions.length,
      5,
      'a session that ran for minutes restarts at once'
    );
  });

  it('resumes when the saved invocation changed even if the settings on disk are current', async () => {
    await h.orchestrator.tick();
    await h.orchestrator.stop();
    const key = `started:${h.nodeId}:claude`;
    const saved = await h.services.kv.get('orchestrator', key);
    assert.ok(saved.hookCommands.gate);
    saved.hookCommands.gate = '/retired/vespiary gate';
    await h.services.kv.set('orchestrator', key, saved);
    await h.orchestrator.start();
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 2);
    assert.equal(h.provider.builds[1]?.resume, true);
  });

  it('starts a session again that an earlier release started with an open umask', async () => {
    await h.orchestrator.tick();
    h.ctx.config.executor = { agentUser: 'agent' };
    const key = `started:${h.nodeId}:claude`;
    const saved = await h.services.kv.get('orchestrator', key);
    delete saved.groupWrites;
    await h.services.kv.set('orchestrator', key, saved);
    const settings = join(h.paths.home, '.gitconfig');
    await writeFile(settings, '');
    await chmod(settings, 0o664);
    for (const sessions of [2, 2]) {
      await h.orchestrator.stop();
      await h.orchestrator.start();
      await h.orchestrator.tick();
      assert.equal(h.tmux.sessions.length, sessions);
    }
    assert.equal(h.provider.builds[1]?.resume, true);
    if (process.platform !== 'win32') {
      const { mode } = await stat(settings);
      assert.equal((mode & 0o777).toString(8), '644', 'before it starts');
    }
  });

  it('fails doctor when the daemon hook directory becomes group writable', async () => {
    await h.orchestrator.tick();
    await chmod(join(h.paths.home, 'bin'), 0o770);
    const check = await gateCheck(h.paths.home);
    assert.equal(check.status, 'fail');
    assert.match(check.detail, /Unsafe hook path .*bin/);
  });

  for (const hook of [
    'gate',
    'statusLine',
    'async',
    'wrong command',
    'timeout',
  ]) {
    it(`regenerates stale ${hook} settings on adoption`, async () => {
      await h.orchestrator.tick();
      await h.orchestrator.stop();
      const path = join(
        h.paths.orchestrator,
        '.vespiary',
        'orchestrator-claude-settings.json'
      );
      const original = await readFile(path, 'utf8');
      const settings = JSON.parse(original);
      const target =
        hook !== 'statusLine'
          ? settings.hooks.PreToolUse[0].hooks[0]
          : settings.statusLine;
      const healthy = await gateCheck(h.paths.home);
      assert.equal(healthy.status, 'ok', healthy.detail);
      if (hook === 'async') {
        target.async = true;
      } else if (hook === 'wrong command') {
        target.command = target.command.replace(/ gate .*/, ' version');
      } else if (hook === 'timeout') {
        target.timeout++;
      } else {
        target.command = '/retired/node /retired/vespiary gate';
      }
      await writeFile(path, JSON.stringify(settings));
      const broken = await gateCheck(h.paths.home);
      assert.equal(broken.status, 'fail');
      await h.orchestrator.start();
      await h.orchestrator.tick();
      assert.equal(h.tmux.sessions.length, 2);
      const regenerated = await readFile(path, 'utf8');
      assert.equal(regenerated, original);
      await h.orchestrator.stop();
      await h.orchestrator.start();
      await h.orchestrator.tick();
      assert.equal(h.tmux.sessions.length, 2);
    });
  }

  it('preserves a multiline Codex composer through upgrade and terms review', async () => {
    await h.orchestrator.stop();
    const account = await h.services.accounts.create({
      label: 'work',
      provider: 'codex',
      authKind: 'cli_login',
    });
    await h.services.settings.update('orchestrator', {
      provider: 'codex',
      account: account.id,
    });
    h.provider.paneHints = createCodexAdapter().paneHints;
    const draft = fixture('codex-idle-composer').replace(
      /› .+Ask Codex.*/u,
      '› keep this\n  second line'
    );
    h.tmux.state.alive = true;
    h.tmux.state.pane = draft;
    await h.orchestrator.start();
    await h.orchestrator.tick();
    const paused = await h.orchestrator.status();
    assert.equal(paused.state, 'needs_setup');
    await h.services.kv.set('integration.terms', `codex:${account.id}`, {
      version: TERMS.codex.version,
    });
    await h.orchestrator.tick();
    assert.equal(h.tmux.state.pane, draft);
    assert.deepEqual(h.tmux.typed, []);
    assert.equal(h.tmux.sessions.length, 0);
  });

  it('adopts a session that is already running instead of starting another', async () => {
    await h.orchestrator.tick();
    await h.orchestrator.stop();
    await h.orchestrator.start();
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 1);
    const status = await h.orchestrator.status();
    assert.equal(status.session?.reason, 'adopted a running session');
  });

  it('restarts a running session it has no record of starting while the gate is on', async () => {
    await h.orchestrator.stop();
    h.tmux.state.alive = true;
    await h.orchestrator.start();
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 1);
    assert.ok(h.provider.builds[0]?.gateCommand);
  });

  it('does not type or start a session once the lease says another node leads', async () => {
    await h.orchestrator.tick();
    const owner = await h.services.people.create({
      name: 'Alice',
      roles: ['owner'],
    });
    h.leader.value = false;
    await h.services.requests.post({
      text: 'hello',
      source: 'chat',
      fromLabel: 'Alice',
      personId: owner.id,
    });
    await settle(50);
    assert.deepEqual(
      h.tmux.typed,
      [],
      'a deposed leader types nothing before its module stops'
    );
    h.tmux.state.alive = false;
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 1, 'nor starts a second orchestrator');
  });

  it('stops on request and stays stopped across ticks until started again', async () => {
    await h.orchestrator.tick();
    const stopped = await h.orchestrator.stopSession({ by: 'user:admin' });
    assert.equal(stopped.state, 'stopped');
    assert.equal(h.tmux.state.alive, false);
    h.clock.advance(10 * MIN);
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 1);
    const started = await h.orchestrator.startSession({ by: 'user:admin' });
    assert.equal(started.state, 'starting');
    assert.equal(h.tmux.sessions.length, 2);
    assert.match(
      String(h.tmux.sessions[1]?.argv.at(-1)),
      /because a session start was requested/
    );
  });

  it('launches with its provider’s default and says no model was chosen', async () => {
    await h.services.settings.update('providers', {
      claude: { preferredModels: ['fake-3'], defaultEffort: 'high' },
    });
    await h.orchestrator.tick();
    assert.equal(h.provider.builds[0]?.model, 'fake-3');
    const status = await h.orchestrator.status();
    assert.equal(status.model, null);
    assert.equal(status.modelChange, undefined);
    const started = await h.services.kv.get(
      'orchestrator',
      `started:${h.nodeId}:claude`
    );
    assert.equal(started.target.defaultModel, 'fake-3');
    assert.equal(started.target.defaultEffort, 'high');
  });

  it('applies model and effort on restart and resumes the same provider', async () => {
    await h.orchestrator.tick();
    await h.orchestrator.restart({ by: 'user:admin' });
    assert.equal(h.tmux.sessions.length, 2);
    await h.services.settings.update('orchestrator', {
      model: 'fake-2',
      effort: 'high',
    });
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 2);
    const pending = await h.orchestrator.status();
    assert.equal(pending.modelChange, 'restart to apply fake-2');
    const restarted = await h.orchestrator.restart({ by: 'user:admin' });
    assert.equal(restarted.modelChange, undefined);
    assert.equal(h.provider.builds[2]?.effort, 'high');
    assert.equal(h.provider.builds[2]?.resume, true);
    await waitUntil(() => h.tmux.sessions.length === 3, {
      what: 'a restart for the new model',
    });
    assert.equal(h.provider.builds[2]?.model, 'fake-2');
    assert.equal(h.countOf('orchestrator.restarted'), 2);
  });

  it('starts a new session when the gate is switched off or on, since a running one keeps its hooks', async () => {
    await h.orchestrator.tick();
    await h.services.settings.update('security', { gate: { enabled: false } });
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 2);
    assert.equal(h.provider.builds[1]?.gateCommand, null);
    await h.orchestrator.tick();
    assert.equal(
      h.tmux.sessions.length,
      2,
      'an ungated session matches the settings'
    );
    await h.services.settings.update('security', { gate: { enabled: true } });
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 3);
    assert.ok(h.provider.builds[2]?.gateCommand);
    assert.equal(h.countOf('orchestrator.restarted'), 2);
  });

  it('restarts an adopted session started without the gate once the gate is on', async () => {
    await h.services.settings.update('security', { gate: { enabled: false } });
    await h.orchestrator.tick();
    await h.orchestrator.stop();
    await h.services.settings.update('security', { gate: { enabled: true } });
    await h.orchestrator.start();
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 2);
    assert.ok(h.provider.builds[1]?.gateCommand);
  });

  it('stops the session when disabled in the settings and refuses a manual start', async () => {
    await h.orchestrator.tick();
    await h.services.settings.update('orchestrator', { enabled: false });
    await waitUntil(() => !h.tmux.state.alive, { what: 'the session to stop' });
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 1);
    await assert.rejects(
      h.orchestrator.startSession({ by: 'user:admin' }),
      /disabled/
    );
  });

  it('keeps the session on a daemon shutdown while leader, and kills it on leadership loss', async () => {
    await h.orchestrator.tick();
    await h.orchestrator.stop();
    assert.equal(h.tmux.state.alive, true);
    await h.orchestrator.start();
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 1, 'adopted');
    h.leader.value = false;
    await h.orchestrator.stop();
    assert.equal(h.tmux.state.alive, false);
    await assert.rejects(
      h.orchestrator.nudge({ by: 'user:admin' }),
      /cluster leader/
    );
  });

  it('starts after a failover with the previous node named in the resume prompt', async () => {
    await h.services.kv.set('orchestrator', 'node', 'n_previous');
    await h.orchestrator.stop();
    await h.orchestrator.start();
    await h.orchestrator.tick();
    assert.match(
      String(h.tmux.sessions[0]?.argv.at(-1)),
      /because of a leader failover from node n_previous/
    );
  });
});
