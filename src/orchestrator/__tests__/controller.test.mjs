import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  appendFile,
  chmod,
  mkdir,
  mkdtempDisposable,
  readFile,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { gateCheck } from '#cli/doctor/environment.mjs';
import { accountHome } from '#providers/accounts.mjs';
import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { readStatusLineWindows } from '#providers/claude/status-line.mjs';
import { waitUntil } from '#test/wait.mjs';

import { LAUNCHER_PATH } from '../launch.mjs';
import { ADVERSARIAL_PANES } from './fixtures/adversarial-panes.mjs';
import {
  createFakeProvider,
  createHarness,
  DIALOG_PANE,
  READY_PANE,
  settle,
} from './fixtures/fakes.mjs';

/** @import { InteractiveSeed } from '#providers/types.d.ts' */

const MIN = 60_000;

/** @typedef {Awaited<ReturnType<typeof createHarness>>} Harness */

/** @param {Harness} h */
const enterPresses = h =>
  h.tmux.typed.filter(entry => Array.isArray(entry) && entry.includes('Enter'))
    .length;

/** @param {Harness} h */
const typedLines = h => h.tmux.typed.filter(entry => typeof entry === 'string');

/**
 * The texts pasted into the fake pane.
 *
 * @param {Harness} h - The harness
 * @returns {string[]} The pasted texts
 */
const pastedTexts = h =>
  h.tmux.typed.flatMap(entry =>
    entry && typeof entry === 'object' && 'paste' in entry ? [entry.paste] : []
  );

/**
 * A pane snapshot from the fixtures.
 *
 * @param {string} name - The fixture
 * @returns {string} Its text
 */
const fixture = name =>
  readFileSync(new URL(`fixtures/panes/${name}.txt`, import.meta.url), 'utf8');

/**
 * Reads the pane with Claude Code's patterns and name, and records every key,
 * paste or literal sent to it.
 *
 * @param {Harness} h - The harness
 * @returns {unknown[][]} What was sent, by call
 */
const claudePane = h => {
  const claude = createClaudeAdapter();
  h.provider.paneHints = claude.paneHints;
  h.provider.label = claude.label;
  /** @type {unknown[][]} */
  const sent = [];
  for (const name of /** @type {const} */ ([
    'sendKeys',
    'pasteText',
    'sendLiteral',
  ])) {
    const send = /** @type {(...args: unknown[]) => Promise<void>} */ (
      h.tmux[name].bind(h.tmux)
    );
    h.tmux[name] = async (/** @type {any[]} */ ...args) => {
      sent.push([name, ...args]);
      await send(...args);
    };
  }

  return sent;
};

/** @param {Harness} h */
const alertsOf = (h, /** @type {string} */ kind) =>
  h.recorded.filter(
    event => event.type === 'alert' && event.data.kind === kind
  );

/** @param {Harness} h */
async function postRequest(h, text = 'What is the status?') {
  return h.services.requests.post({ text, source: 'mcp', fromLabel: 'worker' });
}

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

  it('keeps a busy primary pane when its verification expires', async () => {
    await expiringPrimary(h);
    await h.orchestrator.tick();
    h.tmux.state.pane = 'working (esc to interrupt)';
    h.clock.advance(61 * MIN);
    await h.orchestrator.tick();
    assert.equal(h.tmux.state.kills, 0);
    assert.equal(h.orchestrator.runtime.session?.provider, 'claude');
    h.tmux.state.pane = READY_PANE;
    await h.orchestrator.tick();
    h.clock.advance(MIN);
    await h.orchestrator.tick();
    assert.equal(h.orchestrator.runtime.session?.provider, 'codex');
  });

  it('protects recent primary input and checks again after final usage collection', async t => {
    await expiringPrimary(h);
    await h.orchestrator.tick();
    h.clock.advance(60 * MIN - 1000);
    await h.orchestrator.nudge({ by: 'owner', text: 'keep planning' });
    const { tmuxDriver, runtime } = h.orchestrator;
    t.mock.method(tmuxDriver.usage, 'collect', async () => {
      if (runtime.switching) {
        h.tmux.state.pane = 'working (esc to interrupt)';
      }
      return false;
    });
    h.clock.advance(1000);
    await h.orchestrator.tick();
    assert.equal(h.tmux.state.kills, 0);
    assert.equal(h.tmux.state.pane, READY_PANE);
    h.clock.advance(MIN);
    await h.orchestrator.tick();
    assert.equal(h.tmux.state.pane, 'working (esc to interrupt)');
    assert.equal(h.tmux.state.kills, 0);
    assert.equal(runtime.session?.provider, 'claude');
    assert.equal(runtime.switching, false);
    assert.match(String(typedLines(h)[0]), /keep planning/);
  });

  it('moves a limited session and waits five minutes before returning', async () => {
    await h.services.settings.update('orchestrator', { fallbacks: ['codex'] });
    await h.services.accounts.verifyRun('codex', null, true);
    const { runtime } = h.orchestrator;
    const now = h.clock.now();
    runtime.guard.usageLimit = {
      text: 'weekly limit',
      since: now,
      resetsAt: now + MIN,
      retriedFor: null,
      busyTicks: 0,
    };
    await h.orchestrator.tick();
    assert.equal(runtime.alternate, 'codex');
    assert.match(
      h.provider.builds.at(-1)?.initialPrompt ?? '',
      /Handoff from claude/
    );
    h.clock.advance(MIN);
    await h.orchestrator.tick();
    assert.equal(runtime.alternate, 'codex');
    h.clock.advance(4 * MIN);
    h.tmux.state.pane = 'working (esc to interrupt)';
    await h.orchestrator.tick();
    assert.equal(runtime.alternate, 'codex');
    h.tmux.state.pane = '> ';
    await h.orchestrator.tick();
    h.clock.advance(MIN);
    await h.orchestrator.tick();
    assert.equal(runtime.alternate, null);
    assert.equal(
      h.eventsOf('alert').filter(e => e.data.kind === 'orchestrator.moved')
        .length,
      2
    );
  });

  it('skips an unverified primary until a Grok run succeeds', async () => {
    await h.services.settings.update('orchestrator', {
      provider: 'grok',
      fallbacks: [],
    });
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 0);
    await h.services.accounts.verifyRun('grok', null, true);
    await h.orchestrator.tick();
    assert.equal(h.orchestrator.runtime.session?.provider, 'grok');
  });

  it('launches a verified Grok device login as an alternate', async () => {
    h.provider.detect = async () => ({ installed: true });
    await h.services.settings.update('orchestrator', { fallbacks: ['grok'] });
    const account = await h.services.accounts.create({
      provider: 'grok',
      authKind: 'cli_login',
      label: 'device',
    });
    await h.services.accounts.verifyRun('grok', account.id, true);
    h.orchestrator.runtime.state = 'failed';
    await h.orchestrator.tick();
    assert.equal(h.orchestrator.runtime.alternate, 'grok');
    assert.equal(h.orchestrator.runtime.session?.accountId, account.id);
  });

  it('skips an untested Grok key for a healthy Codex login', async () => {
    await h.services.settings.update('orchestrator', {
      fallbacks: ['claude', 'grok', 'codex'],
    });
    await h.services.accounts.create({
      provider: 'grok',
      authKind: 'api_key',
      label: 'new',
      secret: 'synthetic',
    });
    h.orchestrator.runtime.state = 'failed';
    await h.orchestrator.tick();
    assert.equal(h.orchestrator.runtime.alternate, 'codex');
  });
  it('restores the alternate before adoption and leaves a mismatched pane alone', async () => {
    const { runtime } = h.orchestrator;
    await h.services.settings.update('orchestrator', { fallbacks: ['codex'] });
    await h.services.accounts.verifyRun('codex', null, true);
    runtime.state = 'failed';
    await h.orchestrator.tick();
    await h.orchestrator.stop();
    runtime.alternate = null;
    await h.orchestrator.start();
    await h.orchestrator.tick();
    assert.equal(runtime.session?.provider, 'codex');
    assert.equal(h.tmux.sessions.length, 1);
    await h.orchestrator.stop();
    await runtime.kvSet(`pane:${runtime.nodeId}`, {
      provider: 'claude',
      session: h.tmux.session,
    });
    await h.orchestrator.start();
    await h.orchestrator.tick();
    assert.equal(runtime.state, 'identity mismatch');
    assert.equal(h.tmux.sessions.length, 1);
  });
  it('stops a disallowed alternate even while it is busy', async () => {
    const { runtime } = h.orchestrator;
    await h.services.settings.update('orchestrator', { fallbacks: ['codex'] });
    await h.services.accounts.verifyRun('codex', null, true);
    runtime.state = 'failed';
    await h.orchestrator.tick();
    h.tmux.state.pane = 'working (esc to interrupt)';
    await h.orchestrator.tick();
    await h.services.settings.update('swarm', { allowedProviders: ['claude'] });
    await h.orchestrator.tick();
    assert.equal(runtime.alternate, null);
    assert.equal(h.tmux.state.alive, false);
  });
  it('retires a removed alternate even while the primary is unavailable', async () => {
    const { runtime } = h.orchestrator;
    await h.services.settings.update('orchestrator', { fallbacks: ['codex'] });
    await h.services.accounts.verifyRun('codex', null, true);
    runtime.state = 'failed';
    await h.orchestrator.tick();
    await h.orchestrator.tick();
    h.clock.advance(MIN);
    await h.services.settings.update('orchestrator', { fallbacks: [] });
    await h.orchestrator.tick();
    assert.equal(runtime.alternate, null);
    assert.equal(h.tmux.state.alive, false);
    assert.equal(alertsOf(h, 'orchestrator.removed').length, 1);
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
      /^AUTOMATIC RESUME: .* on node alpha because the Vespiary daemon started/
    );
    assert.ok(envFile?.startsWith(h.paths.run));

    const envInfo = await stat(String(envFile));
    assert.equal(envInfo.mode & 0o777, 0o600);
    const envText = await readFile(String(envFile), 'utf8');
    const env = JSON.parse(envText);
    assert.equal(env.VESPIARY_URL, 'http://127.0.0.1:7777');
    assert.equal(env.FAKE_PROVIDER_ENV, '1');
    assert.equal(env.PATH, '/usr/bin:/bin');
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
    await h.orchestrator.tick();
    const firstToken = h.provider.builds[0]?.mcp?.token;
    h.clock.advance(5 * MIN);
    h.tmux.state.alive = false;
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 2);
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

  it('holds input after a live replacement until an owner restarts', async () => {
    await h.orchestrator.tick();
    h.tmux.state.command = 'grok';
    h.tmux.state.identity = 'orch-test:$1:%1:43:101';
    await h.orchestrator.tick();
    const status = await h.orchestrator.status();
    assert.equal(status.state, 'identity mismatch');
    assert.equal(status.session, null);
    await assert.rejects(
      h.orchestrator.nudge({ by: 'admin', text: 'held message' }),
      /identity mismatch/
    );
    await h.orchestrator.tick();
    assert.deepEqual(h.tmux.typed, []);
    assert.equal(h.tmux.state.kills, 0);
    assert.equal(alertsOf(h, 'orchestrator.identity').length, 1);
    await h.orchestrator.stop();
    h.tmux.state.command = 'claude';
    h.tmux.state.identity = 'orch-test:$1:%1:42:100';
    await h.orchestrator.start();
    await h.orchestrator.tick();
    assert.equal(h.orchestrator.runtime.state, 'identity mismatch');
    assert.deepEqual(h.tmux.typed, []);
    await h.orchestrator.restart({ by: 'owner' });
    await h.orchestrator.tick();
    await h.orchestrator.tick();
    assert.match(String(typedLines(h)[0]), /held message/);
    assert.equal(enterPresses(h), 1);
  });

  it('rechecks the command on a nudge between guard ticks', async () => {
    await h.orchestrator.tick();
    h.tmux.state.command = 'grok';
    await assert.rejects(
      h.orchestrator.nudge({ by: 'admin' }),
      /identity mismatch/
    );
    assert.deepEqual(h.tmux.typed, []);
  });

  it('leaves owner chat pending when the pane changes between ticks', async () => {
    await h.orchestrator.tick();
    const owner = await h.services.people.create({
      name: 'Alice',
      roles: ['owner'],
    });
    h.tmux.state.identity = 'orch-test:$1:%2:42:100';
    const request = await h.services.requests.post({
      text: 'held chat',
      source: 'chat',
      fromLabel: 'Alice',
      personId: owner.id,
    });
    await waitUntil(() => h.orchestrator.runtime.identityMismatch, {
      what: 'the chat identity check',
    });
    const pending = await h.orchestrator.runtime.gatherPending();
    assert.ok(pending.requests.some(item => item.id === request.id));
    assert.deepEqual(h.tmux.typed, []);
  });

  it('withholds Enter if the pid is reused during typing', async () => {
    await h.orchestrator.tick();
    h.tmux.sendLiteral = async () => {
      h.tmux.state.identity = 'orch-test:$1:%1:42:101';
    };
    await assert.rejects(
      h.orchestrator.nudge({ by: 'admin', text: 'hello' }),
      /identity mismatch/
    );
    assert.equal(enterPresses(h), 0);
  });

  it('rejects a replaced pane, reused pid or different account on recovery', async () => {
    await h.services.settings.update('orchestrator', { provider: 'codex' });
    await h.orchestrator.tick();
    const { runtime } = h.orchestrator;
    const key = `pane:${runtime.nodeId}`;
    for (const [command, identity, accountId] of [
      ['grok', 'orch-test:$1:%1:43:101', null],
      ['codex', 'orch-test:$1:%1:44:101', null],
      ['codex', 'orch-test:$1:%1:44:102', null],
      ['codex', 'orch-test:$1:%1:44:102', 'other'],
    ]) {
      await h.orchestrator.stop();
      const previous = await runtime.kvGet(key);
      await runtime.kvSet(key, { ...previous, accountId });
      h.tmux.state.command = String(command);
      h.tmux.state.identity = String(identity);
      const launches = h.tmux.sessions.length;
      await h.orchestrator.start();
      await h.orchestrator.tick();
      assert.equal(runtime.state, 'identity mismatch');
      assert.equal(h.tmux.sessions.length, launches);
      h.tmux.state.command = 'codex';
      await h.orchestrator.restart({ by: 'owner' });
      assert.equal(h.tmux.sessions.length, launches + 1);
    }
  });

  it('leaves an ambiguous legacy pane alone and alerts once', async () => {
    await h.services.settings.update('orchestrator', {
      instances: [{ id: 'second', provider: 'codex' }],
    });
    h.tmux.state.alive = true;
    await h.orchestrator.tick();
    await h.orchestrator.tick();
    assert.equal(h.tmux.state.kills, 0);
    assert.equal(h.tmux.sessions.length, 0);
    assert.equal(alertsOf(h, 'orchestrator.legacy').length, 1);
  });

  it('rejects a matching executable when the saved route identifies another pane', async () => {
    await h.orchestrator.tick();
    await h.orchestrator.stop();
    const { runtime } = h.orchestrator;
    const key = `pane:${runtime.nodeId}`;
    const route = `route:${runtime.nodeId}`;
    const original = h.tmux.state.identity;
    await runtime.kvDelete(key);
    h.tmux.state.command = 'claude';
    h.tmux.state.identity = 'orch-test:$1:%2:44:200';
    await h.orchestrator.start();
    await h.orchestrator.tick();
    await assert.rejects(
      h.orchestrator.nudge({ by: 'owner', text: 'held message' }),
      /identity mismatch/
    );
    await h.orchestrator.tick();
    assert.equal(runtime.state, 'identity mismatch');
    assert.equal(alertsOf(h, 'orchestrator.identity').length, 1);
    assert.deepEqual(h.tmux.typed, []);
    assert.equal(h.tmux.state.kills, 0);
    const pane = await runtime.kvGet(key);
    const saved = await runtime.kvGet(route);
    assert.equal(pane, undefined);
    assert.equal(saved.sessionId, original);
  });

  it('adopts a legacy session and writes its missing identity', async () => {
    await h.orchestrator.tick();
    await h.orchestrator.stop();
    const { runtime } = h.orchestrator;
    const key = `pane:${runtime.nodeId}`;
    h.tmux.state.command = '/bin/claude';
    await runtime.kvDelete(key);
    await runtime.kvDelete(`route:${runtime.nodeId}`);
    runtime.conversation = null;
    await h.orchestrator.start();
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 1);
    assert.equal(h.tmux.state.kills, 0);
    const identity = await runtime.kvGet(key);
    assert.equal(identity.provider, 'claude');
    assert.equal(identity.session, h.tmux.state.identity);
    const status = await h.orchestrator.status();
    assert.equal(status.session?.reason, 'adopted a running session');
  });

  it('leaves a legacy pane with unknown gate status untouched until a deliberate restart', async () => {
    await h.orchestrator.stop();
    h.tmux.state.alive = true;
    await h.orchestrator.start();
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 0);
    assert.equal(h.tmux.state.kills, 0);
    assert.equal(alertsOf(h, 'orchestrator.legacy').length, 1);
  });

  it('nudges an idle orchestrator with waiting work: clear, literal text, Enter', async () => {
    await h.orchestrator.tick();
    const request = await postRequest(h);
    await settle();
    for (let minute = 0; minute < 6; minute += 1) {
      h.clock.advance(MIN);
      await h.orchestrator.tick();
    }
    assert.deepEqual(h.tmux.typed[0], ['C-u']);
    assert.match(
      String(h.tmux.typed[1]),
      new RegExp(
        `Resume your loop: 1 open request\\(s\\).*${request.id} from worker`
      )
    );
    assert.deepEqual(h.tmux.typed[2], ['Enter']);
    assert.equal(h.countOf('orchestrator.nudged'), 1);
    const status = await h.orchestrator.status();
    assert.equal(status.pending.requests, 1);
    assert.ok(status.lastNudgeAt);
  });

  it('never types while a dialog is open, and reports a dialog left open', async () => {
    await h.orchestrator.tick();
    await postRequest(h);
    await settle();
    h.tmux.state.pane = DIALOG_PANE;
    for (let minute = 0; minute < 60; minute += 1) {
      h.clock.advance(MIN);
      await h.orchestrator.tick();
    }
    assert.deepEqual(h.tmux.typed, []);
    assert.equal(h.tmux.sessions.length, 1, 'no restart either');
    const alerts = h.recorded.filter(
      event =>
        event.type === 'alert' && event.data.kind === 'orchestrator.dialog'
    );
    assert.equal(alerts.length, 1);
    const status = await h.orchestrator.status();
    assert.equal(status.dialog, true);
  });

  it('lets the adapter seed first-run answers, and starts even when that fails', async () => {
    /** @type {InteractiveSeed[]} */
    const seeds = [];
    h.provider.seedInteractive = async seed => {
      seeds.push(seed);
      throw new Error('read-only home');
    };
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 1);
    assert.equal(seeds.length, 1);
    assert.equal(seeds[0]?.cwd, h.paths.orchestrator);
    assert.equal(seeds[0]?.vespiaryHome, h.paths.home);
    assert.equal(seeds[0]?.env.HOME, '/home/test');
  });

  it('waits on a sign-in screen without nudging, then restarts once an account is usable', async () => {
    await h.orchestrator.tick();
    await postRequest(h);
    await settle();
    h.tmux.state.pane =
      ' Select login method:\n\n ❯ 1. Claude account with subscription\n';
    for (let step = 0; step < 12; step += 1) {
      h.clock.advance(10 * MIN);
      await h.orchestrator.tick();
    }

    assert.deepEqual(h.tmux.typed, []);
    assert.equal(h.tmux.sessions.length, 1, 'no restart without an account');
    const waiting = await h.orchestrator.status();
    assert.equal(waiting.state, 'needs_login');
    assert.equal(waiting.screen, 'login');
    assert.equal(waiting.session?.accountId, null);
    const alerts = h.recorded.filter(
      event =>
        event.type === 'alert' && event.data.kind === 'orchestrator.needs_login'
    );
    assert.equal(alerts.length, 1);
    await assert.rejects(
      h.orchestrator.nudge({ by: 'admin', text: 'hello' }),
      /sign-in or setup screen/
    );

    const account = await addAccount(h, 'main');
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 2);
    const restarted = h.recorded.find(
      event => event.type === 'orchestrator.restarted'
    );
    assert.equal(restarted?.data.by, 'guard');
    assert.match(String(restarted?.data.reason), /an account became usable/);
    const status = await h.orchestrator.status();
    assert.equal(status.session?.accountId, account.id);
  });

  it('restarts for a CLI login only once it is signed in, and again after a new sign-in', async () => {
    h.provider.loginFiles = ['.credentials.json'];
    await h.orchestrator.tick();
    h.tmux.state.pane =
      ' Select login method:\n\n ❯ 1. Claude account with subscription\n';
    await h.orchestrator.tick();
    const account = await h.services.accounts.create({
      provider: 'claude',
      label: 'login',
      authKind: 'cli_login',
    });
    for (let step = 0; step < 3; step += 1) {
      h.clock.advance(10 * MIN);
      await h.orchestrator.tick();
    }

    assert.equal(h.tmux.sessions.length, 1, 'added but not signed in yet');
    const home = accountHome(h.paths.home, account.id);
    /** Writes the account's login file as `vespiary accounts login` would. */
    const signIn = async () => {
      await mkdir(home, { recursive: true });
      const file = join(home, '.credentials.json');
      await writeFile(file, '{"claudeAiOauth":{}}');
      const at = new Date(h.clock.now());
      await utimes(file, at, at);
    };
    h.clock.advance(MIN);
    await signIn();
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 2, 'signed in: restarted with it');
    const status = await h.orchestrator.status();
    assert.equal(status.session?.accountId, account.id);

    // The login was refused after all: the new session asks again.
    h.tmux.state.pane =
      ' Select login method:\n\n ❯ 1. Claude account with subscription\n';
    for (let step = 0; step < 3; step += 1) {
      h.clock.advance(10 * MIN);
      await h.orchestrator.tick();
    }

    assert.equal(h.tmux.sessions.length, 2, 'the same login: no loop');
    const waiting = await h.orchestrator.status();
    assert.equal(waiting.state, 'needs_login');
    h.clock.advance(MIN);
    await signIn();
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 2, 'confirmed on a later pass');
    h.clock.advance(MIN);
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 3, 'a new sign-in: restarted again');
  });

  it('leaves a session alone when its CLI login is written as its own sign-in screen ends', async () => {
    h.provider.loginFiles = ['.credentials.json'];
    const account = await h.services.accounts.create({
      provider: 'claude',
      label: 'login',
      authKind: 'cli_login',
    });
    await mkdir(accountHome(h.paths.home, account.id), { recursive: true });
    await h.orchestrator.tick();
    const status = await h.orchestrator.status();
    assert.equal(status.session?.accountId, account.id);
    const login =
      ' Select login method:\n\n ❯ 1. Claude account with subscription\n';
    h.tmux.state.pane = login;
    h.clock.advance(10 * MIN);
    await h.orchestrator.tick();

    // Signed in inside the attached pane: the file lands while the sign-in
    // screen still shows, and the CLI moves on before the next pass.
    const home = accountHome(h.paths.home, account.id);
    await mkdir(home, { recursive: true });
    const file = join(home, '.credentials.json');
    await writeFile(file, '{"claudeAiOauth":{}}');
    h.clock.advance(MIN);
    const at = new Date(h.clock.now());
    await utimes(file, at, at);
    await h.orchestrator.tick();
    h.tmux.state.pane = '⏺ Ready.\n\n❯ \n  ? for shortcuts\n';
    h.clock.advance(MIN);
    await h.orchestrator.tick();
    // Its token refresh later rewrites the file: still no restart.
    h.clock.advance(MIN);
    const later = new Date(h.clock.now());
    await utimes(file, later, later);
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 1);
  });

  it('restarts onto another account once its own account is disabled', async () => {
    h.provider.loginFiles = ['.credentials.json'];
    const own = await h.services.accounts.create({
      provider: 'claude',
      label: 'login',
      authKind: 'cli_login',
    });
    await mkdir(accountHome(h.paths.home, own.id), { recursive: true });
    await h.orchestrator.tick();
    h.tmux.state.pane =
      ' Select login method:\n\n ❯ 1. Claude account with subscription\n';
    h.clock.advance(10 * MIN);
    await h.orchestrator.tick();
    const other = await addAccount(h, 'main');
    h.clock.advance(10 * MIN);
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 1, 'its own account still counts');

    await h.services.accounts.update(own.id, { enabled: false });
    h.clock.advance(10 * MIN);
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 2);
    const status = await h.orchestrator.status();
    assert.equal(status.session?.accountId, other.id);
  });

  it('reports a first-run screen as needs_setup and never restarts for it', async () => {
    await h.orchestrator.tick();
    await addAccount(h, 'main');
    h.tmux.state.pane =
      ' Security notes:\n\n 1. Claude can make mistakes\n\n Press Enter to continue…\n';
    for (let step = 0; step < 6; step += 1) {
      h.clock.advance(10 * MIN);
      await h.orchestrator.tick();
    }

    assert.deepEqual(h.tmux.typed, []);
    assert.equal(h.tmux.sessions.length, 1);
    const status = await h.orchestrator.status();
    assert.equal(status.state, 'needs_setup');
    assert.equal(
      h.recorded.filter(
        event =>
          event.type === 'alert' &&
          event.data.kind === 'orchestrator.needs_setup'
      ).length,
      1
    );
  });

  it("never answers Claude Code's theme picker: it reports it as needs_setup, naming the prompt", async () => {
    await h.orchestrator.tick();
    const sent = claudePane(h);
    await postRequest(h);
    await settle();
    h.tmux.state.pane = fixture('claude-theme-auto');
    for (let minute = 0; minute < 10; minute += 1) {
      h.clock.advance(MIN);
      await h.orchestrator.tick();
    }

    assert.deepEqual(sent, []);
    const alerts = alertsOf(h, 'orchestrator.needs_setup');
    assert.equal(alerts.length, 1);
    assert.match(
      String(alerts[0]?.data.text),
      /waiting on a Claude Code prompt: "Choose the text style that looks best with your terminal"/
    );
    assert.match(String(alerts[0]?.data.text), /vespiary orchestrator attach/);
    const status = await h.orchestrator.status();
    assert.equal(status.state, 'needs_setup');
  });

  it('never answers the fullscreen renderer offer: one alert while it stays, one once it is gone', async () => {
    await h.orchestrator.tick();
    const sent = claudePane(h);
    await postRequest(h);
    await settle();
    h.tmux.state.pane = fixture('claude-fullscreen-renderer');
    h.clock.advance(MIN);
    await h.orchestrator.tick();
    assert.equal(alertsOf(h, 'orchestrator.prompt').length, 0, 'not at once');
    for (let minute = 0; minute < 30; minute += 1) {
      h.clock.advance(MIN);
      await h.orchestrator.tick();
    }

    assert.deepEqual(sent, []);
    const alerts = alertsOf(h, 'orchestrator.prompt');
    assert.equal(alerts.length, 1);
    assert.equal(
      alerts[0]?.data.text,
      'The orchestrator is waiting on a Claude Code prompt: "Try the new fullscreen renderer?" (options: Yes, try it / Not now). Vespiary never answers it, and no message or wake reaches the orchestrator until someone does: attach to its session (vespiary orchestrator attach) and answer it, or restart it (vespiary orchestrator restart).'
    );
    assert.equal(alertsOf(h, 'orchestrator.dialog').length, 0);
    const status = await h.orchestrator.status();
    assert.equal(status.dialog, true);
    assert.equal(status.busy, false);

    h.tmux.state.pane = READY_PANE;
    h.clock.advance(MIN);
    await h.orchestrator.tick();
    const cleared = alertsOf(h, 'orchestrator.prompt_cleared');
    assert.equal(cleared.length, 1);
    assert.match(
      String(cleared[0]?.data.text),
      /no longer waiting on a Claude Code prompt: "Try the new fullscreen renderer\?"/
    );
  });

  it('raises one alert for a select prompt it does not know, and never answers or types into it', async () => {
    await h.orchestrator.tick();
    const sent = claudePane(h);
    await postRequest(h);
    await settle();
    h.tmux.state.pane = fixture('claude-select-unknown');
    for (let minute = 0; minute < 30; minute += 1) {
      h.clock.advance(MIN);
      await h.orchestrator.tick();
    }

    assert.deepEqual(sent, []);
    const alerts = alertsOf(h, 'orchestrator.prompt');
    assert.equal(alerts.length, 1);
    assert.match(
      String(alerts[0]?.data.text),
      /"Keep a summary of each session for the next one\?" \(options: Keep summaries \/ Not now\)/
    );
    await assert.rejects(
      h.orchestrator.nudge({ by: 'admin', text: 'hello' }),
      /dialog is open/
    );
  });

  it('never sends a key into any pane of the adversarial review, and alerts on the prompts among them', async () => {
    await h.orchestrator.tick();
    const sent = claudePane(h);
    await postRequest(h);
    await settle();
    sent.length = 0;
    for (const [name, { shows, lines }] of Object.entries(ADVERSARIAL_PANES)) {
      const before = alertsOf(h, 'orchestrator.prompt').length;
      h.tmux.state.pane = lines.join('\n');
      for (let minute = 0; minute < 4; minute += 1) {
        h.clock.advance(MIN);
        await h.orchestrator.tick();
      }

      assert.deepEqual(sent, [], name);
      const raised = alertsOf(h, 'orchestrator.prompt').length - before;
      assert.equal(raised, shows === 'prompt' ? 1 : 0, name);
      // A screen it waits on blocks the nudges too; let it go between panes.
      h.tmux.state.pane = 'Claude\n\n> \n? for shortcuts\n';
      await h.orchestrator.tick();
      sent.length = 0;
    }
  });

  it('pauses on a usage-limit notice: one alert, no nudges, one retry after the reset, then restored', async () => {
    await h.orchestrator.tick();
    await postRequest(h);
    await settle();
    h.tmux.state.pane = [
      '> [WhatsApp] Claudio: any news?',
      "  ⎿  You've hit your weekly limit · resets Jan 3, 12am (UTC)",
      "     /usage-credits to finish what you're working on.",
      '',
      '> ',
    ].join('\n');
    for (let step = 0; step < 18; step += 1) {
      h.clock.advance(10 * MIN);
      await h.orchestrator.tick();
    }

    /** @param {string} kind */
    const alerts = kind =>
      h.recorded.filter(
        event => event.type === 'alert' && event.data.kind === kind
      );
    assert.deepEqual(h.tmux.typed, []);
    assert.equal(h.tmux.sessions.length, 1, 'no restart');
    assert.equal(alerts('orchestrator.stale').length, 0);
    const [paused, ...more] = alerts('orchestrator.usage_limited');
    assert.equal(more.length, 0);
    assert.equal(paused?.data.broadcast, true);
    assert.match(String(paused?.data.text), /resets 2026-01-03 00:00 UTC/);
    const status = await h.orchestrator.status();
    assert.equal(status.state, 'idle');
    assert.equal(status.usageLimited?.resetsAt, Date.UTC(2026, 0, 3));
    const shared = await h.services.kv.get('orchestrator', 'usageLimited');
    assert.deepEqual(shared, status.usageLimited);

    h.clock.set(Date.UTC(2026, 0, 3));
    await h.orchestrator.tick();
    h.clock.advance(10 * MIN);
    await h.orchestrator.tick();
    assert.equal(typedLines(h).length, 1);
    assert.match(String(typedLines(h)[0]), /usage limit should have reset/);

    h.tmux.state.pane = 'working\n* Thinking (esc to interrupt)\n';
    for (let step = 0; step < 2; step += 1) {
      h.clock.advance(MIN);
      await h.orchestrator.tick();
    }

    const [restored] = alerts('orchestrator.usage_restored');
    assert.match(String(restored?.data.text), /after a 48 h 2 min pause/);
    const back = await h.orchestrator.status();
    assert.equal(back.usageLimited, null);
    const cleared = await h.services.kv.get('orchestrator', 'usageLimited');
    assert.equal(cleared, undefined);
  });

  it('re-checks for a dialog right before typing and right before pressing Enter', async () => {
    await h.orchestrator.tick();
    await postRequest(h);
    await settle();
    h.clock.advance(6 * MIN);
    h.tmux.captures.push('> \n', DIALOG_PANE);
    await h.orchestrator.tick();
    assert.deepEqual(
      h.tmux.typed,
      [],
      "a dialog appeared between the guard's look and typing"
    );

    h.clock.advance(20 * MIN);
    h.tmux.captures.push('> \n', '> \n', DIALOG_PANE);
    await h.orchestrator.tick();
    assert.equal(typedLines(h).length, 1, 'the text went in');
    assert.equal(enterPresses(h), 0, 'but Enter is not pressed into a dialog');
    assert.deepEqual(h.tmux.typed.at(-1), ['C-u'], 'and it is cleared again');
  });

  it('clears typed text that reads as a screen, so it does not block the next try', async () => {
    await h.orchestrator.tick();
    const signInPaste =
      '> [message from user:admin via Vespiary admin] the CLI said\nSelect login method:\n  1. Claude account with subscription\n';
    h.tmux.captures.push('> \n', signInPaste);
    await assert.rejects(
      h.orchestrator.nudge({
        by: 'user:admin',
        text: 'the CLI said\nSelect login method:\n1. Claude account with subscription',
      }),
      /sign-in or setup screen/
    );
    assert.equal(enterPresses(h), 0);
    assert.deepEqual(h.tmux.typed.at(-1), ['C-u'], 'the input box is cleared');

    await h.orchestrator.nudge({ by: 'user:admin', text: 'hello' });
    assert.equal(enterPresses(h), 1, 'the next message goes through');
  });

  it('restarts after two ignored nudges, keeping the conversation', async () => {
    await h.services.settings.update('orchestrator', {
      guard: {
        nudgeAfterIdleSec: 60,
        nudgeCooldownSec: 60,
        restartAfterIdleSec: 150,
        restartMinIntervalSec: 600,
      },
    });
    await settle();
    await h.orchestrator.tick();
    await postRequest(h);
    await settle();
    for (let minute = 0; minute < 3; minute += 1) {
      h.clock.advance(MIN);
      await h.orchestrator.tick();
    }
    assert.equal(h.countOf('orchestrator.nudged'), 2);
    assert.equal(h.tmux.sessions.length, 2);
    assert.equal(h.tmux.state.kills, 1);
    const restarted = h.recorded.find(
      event => event.type === 'orchestrator.restarted'
    );
    assert.equal(restarted?.data.by, 'guard');
    assert.ok(h.tmux.sessions[1]?.argv.includes('--continue'));
  });

  it("types the owner's chat message in at once, and nobody else's", async () => {
    await h.orchestrator.tick();
    const owner = await h.services.people.create({
      name: 'Alice',
      roles: ['owner'],
    });
    const member = await h.services.people.create({
      name: 'Bob',
      roles: ['member'],
    });
    await h.services.requests.post({
      text: 'queue the docs fix\nnow',
      source: 'chat',
      fromLabel: 'Alice',
      personId: owner.id,
      chatKind: 'dm',
    });
    await waitUntil(() => enterPresses(h) === 1, { what: "the owner's line" });
    assert.match(
      pastedTexts(h)[0] ?? '',
      /^\[chat from Alice via chat DM, request r_\w+: .*\]\n\nqueue the docs fix\nnow$/
    );
    await h.services.requests.post({
      text: 'do it',
      source: 'chat',
      fromLabel: 'Bob',
      personId: member.id,
    });
    await settle();
    assert.equal(enterPresses(h), 1);
  });

  it('pastes a long owner message whole, line breaks included', async () => {
    await h.orchestrator.tick();
    const owner = await h.services.people.create({
      name: 'Alice',
      roles: ['owner'],
    });
    const paragraphs = Array.from(
      { length: 12 },
      (_, index) => `Paragraph ${index + 1}: ${'detail '.repeat(60).trim()}`
    );
    const text = paragraphs.join('\n\n');
    await h.services.requests.post({
      text,
      source: 'chat',
      fromLabel: 'Alice',
      personId: owner.id,
      chatKind: 'group',
    });
    await waitUntil(() => enterPresses(h) === 1, { what: "the owner's paste" });
    const [pasted] = pastedTexts(h);
    assert.ok(text.length > 4000);
    assert.ok(pasted?.endsWith(`]\n\n${text}`), 'nothing cut, nothing joined');
    assert.deepEqual(typedLines(h), [], 'a long message is never typed');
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

  it("leaves the owner's message as a request while a dialog is open", async () => {
    await h.orchestrator.tick();
    const owner = await h.services.people.create({
      name: 'Alice',
      roles: ['owner'],
    });
    h.tmux.state.pane = DIALOG_PANE;
    await h.services.requests.post({
      text: 'hello',
      source: 'chat',
      fromLabel: 'Alice',
      personId: owner.id,
    });
    await settle(50);
    assert.deepEqual(h.tmux.typed, []);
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
      /because user:admin started it/
    );
  });

  it('restarts on request and on a provider or model change', async () => {
    await h.orchestrator.tick();
    await h.orchestrator.restart({ by: 'user:admin' });
    assert.equal(h.tmux.sessions.length, 2);
    await h.services.settings.update('orchestrator', { model: 'fake-2' });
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

  it("sends a manual nudge or an admin's message, but not into a dialog", async () => {
    await h.orchestrator.tick();
    await h.orchestrator.nudge({ by: 'user:admin' });
    assert.match(String(typedLines(h)[0]), /^Heartbeat from Vespiary/);
    await h.orchestrator.nudge({
      by: 'user:admin',
      text: 'look at the failing build',
    });
    assert.match(
      String(typedLines(h)[1]),
      /^\[message from user:admin via Vespiary admin\] look at the failing build$/
    );
    h.tmux.state.pane = DIALOG_PANE;
    await assert.rejects(
      h.orchestrator.nudge({ by: 'user:admin' }),
      /dialog is open/
    );
    const pane = await h.orchestrator.pane({ lines: 10 });
    assert.equal(pane.text, DIALOG_PANE.trimEnd());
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

describe('orchestrator controller (headless mode)', () => {
  /** @type {Harness} */
  let h;
  beforeEach(async () => {
    h = await createHarness({
      provider: createFakeProvider({ interactive: false }),
    });
    await h.services.settings.update('orchestrator', { mode: 'headless' });
    await h.orchestrator.start();
  });
  afterEach(async () => {
    await h.close();
  });

  it('verifies a pinned API key on upgrade and after ordinary expiry', async t => {
    const { accounts, settings } = h.services;
    const account = await accounts.create({
      provider: 'claude',
      label: 'existing',
      authKind: 'api_key',
      secret: 'synthetic',
    });
    accounts.registerTester('claude', async () => ({ ok: true, detail: 'OK' }));
    await settings.update('orchestrator', {
      account: account.id,
      fallbacks: [],
    });
    await settings.update('swarm', { verificationHours: 1 });
    const probes = successfulProbe(t, h, account.id);
    await h.orchestrator.tick();
    await turnFinished(h);
    await h.orchestrator.nudge({ by: 'owner', text: 'after upgrade' });
    await turnFinished(h);
    for (let minute = 15; minute <= 180; minute += 15) {
      h.clock.advance(15 * MIN);
      await h.orchestrator.tick();
      await turnFinished(h);
    }
    assert.ok(
      h.provider.turns.some(turn =>
        turn.initialPrompt?.includes('after upgrade')
      )
    );
    const checks = probes.mock.callCount();
    assert.ok(checks >= 2);
    h.clock.advance(60 * MIN);
    await h.orchestrator.nudge({ by: 'owner', text: 'before the next tick' });
    await turnFinished(h);
    assert.equal(probes.mock.callCount(), checks + 1);
    assert.match(
      String(h.provider.turns.at(-1)?.initialPrompt),
      /before the next tick/
    );
    assert.deepEqual(h.orchestrator.runtime.wakes, []);
  });

  it('probes the saved conversation account after a weekly limit with another key available', async t => {
    const first = await addAccount(h, 'a');
    await h.orchestrator.tick();
    await turnFinished(h);
    assert.equal(h.provider.turns[0]?.account?.id, first.id);
    await addAccount(h, 'b');
    nextScript(
      h,
      `process.stderr.write("You've hit your weekly limit · resets Jan 3, 12am (UTC)"); process.exitCode = 1;`
    );
    await h.orchestrator.nudge({ by: 'owner', text: 'first request' });
    await turnFinished(h);
    await h.orchestrator.tick();
    assert.equal(
      h.orchestrator.runtime.guard.usageLimit?.resetsAt,
      Date.UTC(2026, 0, 3)
    );
    await h.orchestrator.nudge({ by: 'owner', text: 'second request' });
    const probes = successfulProbe(t, h, first.id);
    h.clock.set(Date.UTC(2026, 0, 3));
    for (let minute = 15; minute <= 240; minute += 15) {
      h.clock.advance(15 * MIN);
      await h.orchestrator.tick();
      await turnFinished(h);
    }
    assert.equal(probes.mock.callCount(), 1);
    const delivered = h.provider.turns
      .slice(2)
      .find(turn => turn.initialPrompt?.includes('second request'));
    assert.match(String(delivered?.initialPrompt), /first request/);
    assert.equal(delivered?.account?.id, first.id);
    assert.equal(h.provider.turns[2]?.sessionId, 'sess-new');
    assert.equal(delivered?.sessionId, 'sess-sess-new');
    assert.deepEqual(h.orchestrator.runtime.wakes, []);
  });

  it('keeps an accepted nudge running across primary verification expiry', async () => {
    await expiringPrimary(h);
    await h.orchestrator.tick();
    await idle(h);
    h.clock.advance(59 * MIN);
    nextScript(h, 'setInterval(() => {}, 1000)');
    const accepted = await h.orchestrator.nudge({
      by: 'owner',
      text: 'keep planning',
    });
    assert.deepEqual(accepted, { ok: true });
    await waitUntil(() => h.provider.turns.length === 2, { what: 'the nudge' });
    h.clock.advance(2 * MIN);
    await h.orchestrator.tick();
    const { runtime } = h.orchestrator;
    assert.equal(runtime.session?.provider, 'claude');
    assert.equal(h.orchestrator.headless.running, true);
    assert.equal(h.provider.turns.length, 2);
    const saved = await runtime.kvGet('wakes');
    assert.match(saved.join(' '), /keep planning/);

    await h.services.settings.update('swarm', { allowedProviders: ['codex'] });
    await h.orchestrator.tick();
    assert.equal(runtime.alternate, 'codex');
    await waitUntil(
      () => h.provider.turns.length >= 4 && !h.orchestrator.headless.running,
      {
        what: 'the revoked primary’s pending nudge',
      }
    );
    assert.match(
      String(h.provider.turns.at(-1)?.initialPrompt),
      /keep planning/
    );
    const delivered = await runtime.kvGet('wakes');
    assert.deepEqual(delivered, []);
  });

  it('replays interrupted messages after explicit revocation and clears only delivered lines', async () => {
    await h.services.settings.update('orchestrator', { fallbacks: ['codex'] });
    await h.services.accounts.verifyRun('codex', null, true);
    const { runtime, headless } = h.orchestrator;
    runtime.state = 'failed';
    await h.orchestrator.tick();
    await idle(h);
    assert.equal(runtime.alternate, 'codex');
    nextScript(h, 'setInterval(() => {}, 1000)');
    headless.wake('first message');
    await waitUntil(() => h.provider.turns.length === 2, { what: 'the wake' });
    await h.orchestrator.nudge({ by: 'owner', text: 'second message' });
    h.clock.advance(6 * MIN);
    await h.services.settings.update('swarm', { allowedProviders: ['claude'] });
    await h.orchestrator.tick();
    assert.equal(runtime.alternate, null);
    await waitUntil(() => h.provider.turns.length >= 4 && !headless.running, {
      what: 'handoff and delivery',
    });
    const prompt = String(h.provider.turns.at(-1)?.initialPrompt);
    assert.match(prompt, /first message/);
    assert.match(prompt, /second message/);
    const saved = await runtime.kvGet('wakes');
    assert.deepEqual(saved, []);
  });

  for (const scenario of [
    'connection reset',
    'pinned restart',
    'expired verification',
  ]) {
    it(`delivers an accepted message after quota recovery with ${scenario}`, async t => {
      const account = await addAccount(h, 'limited');
      const weekly = scenario === 'expired verification';
      const restart = scenario === 'pinned restart';
      if (restart) {
        await h.services.settings.update('orchestrator', {
          account: account.id,
        });
      }
      const reset = weekly ? Date.UTC(2026, 0, 3) : Date.UTC(2026, 0, 1, 5);
      const notice = weekly
        ? 'weekly limit · resets Jan 3, 12am'
        : 'usage limit · resets 5am';
      nextScript(
        h,
        `process.stderr.write("You've hit your ${notice} (UTC)"); process.exitCode = 1;`
      );
      await h.orchestrator.tick();
      await waitUntil(() => !h.orchestrator.headless.running, {
        what: 'quota failure',
      });
      await h.orchestrator.tick();
      assert.equal(h.orchestrator.runtime.guard.usageLimit?.resetsAt, reset);
      await h.orchestrator.nudge({ by: 'owner', text: 'resume planning' });
      if (restart) {
        await h.orchestrator.stop();
        h.orchestrator = h.controller();
        await h.orchestrator.start();
      }
      const { runtime, headless, setup } = h.orchestrator;
      const prepare = t.mock.method(setup, 'prepare');
      const probes = successfulProbe(t, h, account.id);
      h.clock.set(reset - MIN);
      await h.orchestrator.tick();
      await waitUntil(() => !headless.running, { what: 'cooldown' });
      assert.equal(prepare.mock.callCount(), 0);
      assert.equal(probes.mock.callCount(), 0);
      h.clock.set(reset + MIN);
      if (scenario === 'connection reset') {
        nextScript(
          h,
          'process.stderr.write("connection reset"); process.exitCode = 1;'
        );
      }
      await h.orchestrator.tick();
      await waitUntil(() => !headless.running, { what: 'reset invocation' });
      if (scenario === 'connection reset') {
        await h.orchestrator.tick();
        assert.equal(headless.running, false);
        assert.equal(h.provider.turns.length, 2);
        assert.match(runtime.wakes.join(' '), /resume planning/);
      }
      for (let tick = 0; tick < 10; tick++) {
        h.clock.advance(15 * MIN);
        await h.orchestrator.tick();
        await waitUntil(() => !headless.running, { what: 'recovery turn' });
      }
      assert.equal(probes.mock.callCount(), weekly ? 1 : 0);
      assert.equal(runtime.guard.usageLimit, null);
      const delivered = h.provider.turns.filter(turn =>
        turn.initialPrompt?.includes('resume planning')
      );
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0].account?.id, account.id);
      const saved = await runtime.kvGet('wakes');
      assert.deepEqual(saved, []);
    });
  }

  for (const preparationFails of [false, true]) {
    it(`retries a verified API key after the 05:00 quota reset${preparationFails ? ' even if preparation fails once' : ''}`, async t => {
      const account = await addAccount(h, 'limited');
      nextScript(
        h,
        `process.stderr.write("You've hit your usage limit · resets 5am (UTC)"); process.exitCode = 1;`
      );
      const { headless, runtime, setup } = h.orchestrator;
      await h.orchestrator.tick();
      await idle(h);
      await h.orchestrator.tick();
      const reset = Date.UTC(2026, 0, 1, 5);
      assert.equal(runtime.guard.usageLimit?.resetsAt, reset);
      h.clock.set(reset + MIN);
      if (preparationFails) {
        const prepare = t.mock.method(setup, 'prepare');
        prepare.mock.mockImplementationOnce(async () => {
          throw new Error('temporary preparation failure');
        });
        await h.orchestrator.tick();
        await waitUntil(() => !headless.running, {
          what: 'failed preparation',
        });
        assert.equal(h.provider.turns.length, 1);
      }
      await h.orchestrator.tick();
      await waitUntil(() => !headless.running, { what: 'reset retry' });
      await h.orchestrator.tick();
      assert.equal(h.provider.turns.length, 2);
      assert.equal(h.provider.turns[1].account?.id, account.id);
      assert.equal(runtime.guard.usageLimit, null);
      assert.equal(runtime.state, 'idle');
    });
  }

  for (const [error, expected] of /** @type {const} */ ([
    ['connection reset', true],
    ['invalid API key', false],
  ])) {
    it(`records verification as ${expected} after ${error}`, async () => {
      const account = await addAccount(h, 'main');
      nextScript(h, `process.stderr.write("${error}"); process.exitCode = 1;`);
      await h.orchestrator.tick();
      await idle(h);
      const verified = await h.services.accounts.verified(
        'claude',
        account,
        24
      );
      assert.equal(verified, expected);
    });
  }

  it('resumes a legacy headless session without a route record', async () => {
    const { runtime } = h.orchestrator;
    await runtime.kvSet(`session:${runtime.nodeId}:claude`, { id: 'legacy' });
    await h.orchestrator.tick();
    await idle(h);
    assert.equal(h.provider.turns[0]?.sessionId, 'legacy');
    const route = await runtime.kvGet(`route:${runtime.nodeId}`);
    assert.ok(route.sessionId);
  });

  it('resumes the saved headless alternate and keeps pending messages', async t => {
    const starts = t.mock.method(h.orchestrator.headless, 'startTurn');
    const { runtime } = h.orchestrator;
    await h.services.settings.update('orchestrator', { fallbacks: ['codex'] });
    await h.services.accounts.verifyRun('codex', null, true);
    runtime.state = 'failed';
    await h.orchestrator.tick();
    await waitUntil(async () => runtime.state === 'idle', {
      what: 'alternate turn',
    });
    h.orchestrator.headless.wake('owner message');
    await h.orchestrator.stop();
    runtime.alternate = null;
    runtime.wakes = [];
    await h.orchestrator.start();
    assert.equal(runtime.alternate, 'codex');
    assert.deepEqual(runtime.wakes, ['owner message']);
    await h.orchestrator.tick();
    await waitUntil(
      () => h.provider.turns.length >= 3 && !h.orchestrator.headless.running,
      { what: 'the resume and queued wake to finish' }
    );
    assert.equal(runtime.state, 'idle');
    assert.equal(runtime.session?.provider, 'codex');
    assert.equal(h.provider.turns[1]?.sessionId, 'sess-new');
    assert.equal(h.provider.turns.length, 3);
    const prompts = starts.mock.calls.map(call => call.arguments[0]);
    assert.equal(prompts.join('\n').split('owner message').length, 2);
    assert.deepEqual(runtime.wakes, []);
    const saved = await runtime.kvGet('wakes');
    assert.deepEqual(saved, []);
  });
  it('runs the resume prompt as a first turn, keeps the session id and records usage', async () => {
    await h.orchestrator.tick();
    await waitUntil(
      async () => {
        const current = await h.orchestrator.status();
        return current.state === 'idle';
      },
      { what: 'the first turn' }
    );
    assert.equal(h.tmux.sessions.length, 0);
    const pane = await h.orchestrator.pane();
    assert.match(pane.text, /^prompt: AUTOMATIC RESUME/);
    assert.match(pane.text, /\[tool list_requests\]/);
    assert.match(
      pane.text,
      /env: FAKE_PROVIDER_ENV,VESPIARY_GATE_CONFIG,VESPIARY_HOME,VESPIARY_TOKEN,VESPIARY_URL$/m
    );
    const saved = await h.services.kv.get(
      'orchestrator',
      `session:${h.nodeId}:claude`
    );
    assert.deepEqual(saved, { id: 'sess-new', accountId: null });
    const usage = await h.services.usage.summary({ by: 'role' });
    assert.equal(usage[0]?.key, 'orchestrator');
    assert.equal(usage[0]?.inputTokens, 10);
  });

  it('names the provider and model in its state changes, for the status card', async () => {
    await h.services.settings.update('orchestrator', { model: 'fake-2' });
    await h.orchestrator.tick();
    await idle(h);
    const states = h.eventsOf('orchestrator.state');
    const last = states.at(-1);
    assert.equal(last?.data.state, 'idle');
    assert.equal(last?.data.provider, 'claude');
    assert.equal(last?.data.model, 'fake-2');
    assert.equal(last?.data.mode, 'headless');
    const latest = await h.services.eventsLog.latest('orchestrator.state');
    assert.equal(latest?.data.model, 'fake-2');
  });

  it('records the usage windows a turn reported and shows them in the status', async () => {
    // Within a week of the manual clock's start, or the daemon bounds it.
    const resetsAt = Date.UTC(2026, 0, 3);
    await h.close();
    h = await createHarness({
      provider: createFakeProvider({
        interactive: false,
        headlessScript: `process.stdin.resume(); process.stdin.on("end", () => {
          process.stdout.write(JSON.stringify({ type: "limits", windows: [{ kind: "weekly", usedPercent: 61, resetsAt: ${resetsAt}, windowMinutes: 10080 }] }) + "\\n");
          process.stdout.write(JSON.stringify({ type: "result", text: "done", sessionId: "s" }) + "\\n");
        });`,
      }),
    });
    await h.services.settings.update('orchestrator', { mode: 'headless' });
    await h.orchestrator.start();
    await h.orchestrator.tick();
    await idle(h);
    const status = await h.orchestrator.status();
    assert.deepEqual(
      status.usageWindows.map(window => [
        window.kind,
        window.usedPercent,
        window.resetsAt,
      ]),
      [['weekly', 61, resetsAt]]
    );
    const latest = await h.services.eventsLog.latest('orchestrator.state');
    assert.equal(latest?.data.accountId, null);
  });

  it('wakes on events with a turn that resumes the session', async () => {
    await h.orchestrator.tick();
    await waitUntil(
      async () => {
        const current = await h.orchestrator.status();
        return current.state === 'idle';
      },
      { what: 'the first turn' }
    );
    await postRequest(h, 'ship it?');
    await waitUntil(() => h.provider.turns.length === 2, {
      what: 'the wake turn',
    });
    await waitUntil(
      async () => {
        const current = await h.orchestrator.status();
        return current.state === 'idle';
      },
      { what: 'the wake turn to end' }
    );
    assert.equal(h.provider.turns[1]?.sessionId, 'sess-new');
    const pane = await h.orchestrator.pane();
    assert.match(
      pane.text,
      /^prompt: Vespiary woke you because something changed:/
    );
  });

  it('wakes when someone reopens a request', async () => {
    await h.orchestrator.tick();
    await idle(h);
    const request = await postRequest(h, 'ship it?');
    await waitUntil(() => h.provider.turns.length === 2, {
      what: 'the wake turn for the new request',
    });
    await idle(h);
    await h.services.requests.close(request.id, { by: 'owner' });
    await settle();
    await idle(h);
    const before = h.provider.turns.length;
    await h.services.requests.reopen(request.id, { by: 'owner' });
    await waitUntil(() => h.provider.turns.length === before + 1, {
      what: 'the wake turn',
    });
    await idle(h);
    const pane = await h.orchestrator.pane();
    assert.match(
      pane.text,
      /^prompt: Vespiary woke you because something changed:/
    );
  });

  it('reports a failing turn and records the error on the status', async () => {
    await h.close();
    h = await createHarness({
      provider: createFakeProvider({
        interactive: false,
        headlessScript:
          'process.stderr.write("auth expired\\n"); process.exit(3);',
      }),
    });
    await h.services.settings.update('orchestrator', { mode: 'headless' });
    await h.orchestrator.start();
    await h.orchestrator.tick();
    await waitUntil(
      async () => {
        const current = await h.orchestrator.status();
        return current.state === 'failed';
      },
      { what: 'the failed turn' }
    );
    const status = await h.orchestrator.status();
    assert.equal(status.error, 'auth expired');
    assert.equal(status.lastTurn?.exitCode, 3);
  });

  it('pauses on a usage-limited turn and cools its account down to the reset', async () => {
    await h.close();
    h = await createHarness({
      provider: createFakeProvider({
        interactive: false,
        headlessScript:
          'process.stderr.write("You\'ve hit your weekly limit · resets Jan 3, 12am (UTC)\\n"); process.exit(1);',
      }),
    });
    const account = await addAccount(h, 'main');
    await h.services.settings.update('orchestrator', { mode: 'headless' });
    await h.orchestrator.start();
    await h.orchestrator.tick();
    await waitUntil(
      async () => {
        const current = await h.orchestrator.status();
        return current.state === 'failed';
      },
      { what: 'the limited turn' }
    );
    const cooled = await h.services.accounts.get(account.id);
    assert.equal(cooled.cooldownUntil, Date.UTC(2026, 0, 3));

    await h.orchestrator.tick();
    const status = await h.orchestrator.status();
    assert.equal(status.usageLimited?.resetsAt, Date.UTC(2026, 0, 3));
    assert.equal(
      h.recorded.filter(
        event =>
          event.type === 'alert' &&
          event.data.kind === 'orchestrator.usage_limited'
      ).length,
      1
    );

    // Events wait for the reset instead of running turns that fail.
    await postRequest(h, 'anyone?');
    await settle();
    h.clock.advance(60 * MIN);
    await h.orchestrator.tick();
    await settle();
    assert.equal(h.provider.turns.length, 1);
  });

  it('refuses headless mode for a provider without it', async () => {
    await h.close();
    h = await createHarness({
      provider: createFakeProvider({ headless: false }),
    });
    await h.services.settings.update('orchestrator', { mode: 'headless' });
    await h.orchestrator.start();
    await h.orchestrator.tick();
    await waitUntil(
      async () => {
        const current = await h.orchestrator.status();
        return current.state === 'failed';
      },
      { what: 'the refusal' }
    );
    const status = await h.orchestrator.status();
    assert.match(String(status.error), /no headless mode/);
  });
});

/** @param {Harness} h - Test controller */
const turnFinished = h =>
  waitUntil(() => !h.orchestrator.headless.running, { what: 'headless turn' });

/**
 * @param {import('node:test').TestContext} t - Test mocks
 * @param {Harness} h - Test controller
 * @param {string} accountId - Expected probe credential
 */
const successfulProbe = (t, h, accountId) => {
  const probes = t.mock.method(h.provider, 'buildExec', () => {
    return {
      command: process.execPath,
      args: [
        '-e',
        'console.log(JSON.stringify({type:"result",result:"OK",is_error:false}))',
      ],
      env: {},
      stdin: 'ignore',
      files: [],
      parser: 'claude',
    };
  });
  // Probe errors are caught by the controller, so check the calls outside it.
  t.after(() => {
    for (const {
      arguments: [options],
    } of probes.mock.calls) {
      assert.ok(options);
      assert.equal(options.account?.id, accountId);
      assert.equal(options.mcp, undefined);
    }
  });
  return probes;
};

/** @param {Harness} h @param {string} label */
const addAccount = async (h, label) => {
  const account = await h.services.accounts.create({
    provider: 'claude',
    label,
    authKind: 'api_key',
    secret: `sk-ant-${label}`,
  });
  await h.services.accounts.verifyRun('claude', account.id, true);
  return account;
};

/**
 * Give Claude a key that expires an hour into a session.
 * @param {Harness} h - Test controller
 */
const expiringPrimary = async h => {
  await addAccount(h, 'primary');
  await h.services.settings.update('swarm', { verificationHours: 1 });
  await h.services.settings.update('orchestrator', { fallbacks: ['codex'] });
  await h.services.accounts.verifyRun('codex', null, true);
};

/**
 * Change just the next fake provider process.
 * @param {Harness} h - Test controller
 * @param {string} script - Node program
 */
const nextScript = (h, script) => {
  const build = h.provider.buildHeadlessTurn;
  assert.ok(build);
  h.provider.buildHeadlessTurn = opts => {
    h.provider.buildHeadlessTurn = build;
    const invocation = build(opts);
    invocation.args[1] = script;
    return invocation;
  };
};

/** @param {Harness} h */
const idle = h =>
  waitUntil(
    async () => {
      const status = await h.orchestrator.status();
      return status.state === 'idle' || status.state === 'failed';
    },
    { what: 'the turn to end' }
  );

/** @param {string} id @param {number} input */
const transcriptLine = (id, input) =>
  `${JSON.stringify({
    type: 'text',
    usage: {
      scope: 'partial',
      id,
      entries: [
        {
          model: 'fake-1',
          inputTokens: input,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costUsd: null,
        },
      ],
    },
  })}\n`;

describe('orchestrator controller (accounts, detection and diagnostics)', () => {
  /** @type {Harness} */
  let h;
  afterEach(async () => {
    await h.close();
  });

  /** @param {Parameters<typeof createFakeProvider>[0]} [providerOptions] @param {'tmux' | 'headless'} [mode] */
  const open = async (providerOptions = {}, mode = 'headless') => {
    h = await createHarness({
      provider: createFakeProvider({
        interactive: mode === 'tmux',
        ...providerOptions,
      }),
    });
    await h.services.settings.update('orchestrator', { mode });
    await h.orchestrator.start();
  };

  it('passes what detection found to the builder and refuses a provider that is not installed', async () => {
    await open({
      detected: {
        installed: true,
        authenticated: true,
        version: '1.2.3',
        via: 'opencode',
      },
    });
    await h.orchestrator.tick();
    await idle(h);
    assert.deepEqual(h.provider.turns[0]?.detected, {
      installed: true,
      version: '1.2.3',
      authenticated: true,
      via: 'opencode',
    });
    await h.close();

    await open({
      detected: {
        installed: false,
        errorCode: 'ENOENT',
        detail: 'spawn fake ENOENT',
      },
    });
    await h.orchestrator.tick();
    await idle(h);
    const status = await h.orchestrator.status();
    assert.match(status.error ?? '', /^Fake Claude isn't installed on .+/);
    assert.equal(h.provider.turns.length, 0);
  });

  it('detects the provider again on a manual restart, and says when its CLI is not executable', async () => {
    /** @type {{ detected: import('#providers/types.d.ts').DetectResult }} */
    const options = {
      detected: {
        installed: false,
        errorCode: 'EACCES',
        detail: '/opt/fake/agent is not executable (EACCES)',
      },
    };
    h = await createHarness({
      provider: createFakeProvider(options),
    });
    await h.services.settings.update('orchestrator', { mode: 'headless' });
    await h.orchestrator.start();
    await h.orchestrator.tick();
    await idle(h);
    const failed = await h.orchestrator.status();
    assert.equal(
      failed.error,
      'Fake Claude cannot be run: /opt/fake/agent is not executable (EACCES)'
    );

    options.detected = {
      installed: true,
      authenticated: true,
      version: '1.0.0',
    };
    await h.orchestrator.tick();
    await idle(h);
    assert.equal(h.provider.turns.length, 0, 'a tick reuses the detection');

    await h.orchestrator.restart({ by: 'user:admin' });
    await waitUntil(() => h.provider.turns.length === 1, {
      what: 'a turn after the restart',
    });
    await idle(h);
    const fixed = await h.orchestrator.status();
    assert.equal(fixed.error, null);
  });

  it('keeps a headless session on the account it was made with, and starts afresh when that account goes', async () => {
    await open();
    const first = await addAccount(h, 'a');
    const second = await addAccount(h, 'b');
    await h.orchestrator.tick();
    await idle(h);
    await postRequest(h, 'one');
    await waitUntil(() => h.provider.turns.length === 2, {
      what: 'the second turn',
    });
    await idle(h);
    assert.equal(h.provider.turns[0]?.account?.id, first.id);
    assert.equal(
      h.provider.turns[1]?.account?.id,
      first.id,
      "no rotation away from the session's home"
    );
    assert.equal(h.provider.turns[1]?.sessionId, 'sess-new');

    await h.services.accounts.update(first.id, { enabled: false });
    await postRequest(h, 'two');
    await waitUntil(() => h.provider.turns.length === 3, {
      what: 'the third turn',
    });
    await idle(h);
    const third = h.provider.turns[2];
    assert.equal(third?.account?.id, second.id);
    assert.equal(
      third?.sessionId,
      undefined,
      "a session from another account's home is not resumed"
    );
    assert.match(
      String(third?.initialPrompt),
      /^AUTOMATIC RESUME: .*previous session could not be resumed/
    );
    assert.match(
      String(third?.initialPrompt),
      /Vespiary woke you because something changed/
    );
  });

  it('drops a session the CLI cannot resume without blaming the account', async () => {
    await open({
      headlessScript: `
        if (process.argv[1]) { process.stderr.write("No conversation found\\n"); process.exit(1); }
        process.stdin.resume();
        process.stdin.on("end", () => {
          process.stdout.write(JSON.stringify({ type: "session", sessionId: "sess-fresh" }) + "\\n");
        });
      `,
    });
    const account = await addAccount(h, 'a');
    await h.services.kv.set('orchestrator', `session:${h.nodeId}:claude`, {
      id: 'sess-gone',
      accountId: account.id,
    });
    await h.orchestrator.tick();
    await idle(h);
    assert.equal(h.provider.turns[0]?.sessionId, 'sess-gone');
    const saved = await h.services.kv.get(
      'orchestrator',
      `session:${h.nodeId}:claude`
    );
    assert.equal(saved, undefined, 'the next turn starts a fresh session');
    const after = await h.services.accounts.get(account.id);
    assert.equal(after.lastError, null);
  });

  it("records only a resumed turn's own spend when the provider reports session totals", async () => {
    await open({
      sessionUsage: true,
      headlessScript: `
        process.stdin.resume();
        process.stdin.on("end", () => {
          const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
          const inputTokens = process.argv[1] ? 25 : 10;
          out({ type: "session", sessionId: "sess-1" });
          out({ type: "usage", usage: { scope: "total", entries: [{ model: "fake-1", inputTokens, outputTokens: 0,
            cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: null }] } });
        });
      `,
    });
    await h.orchestrator.tick();
    await idle(h);
    await postRequest(h, 'one');
    await waitUntil(() => h.provider.turns.length === 2, {
      what: 'the resumed turn',
    });
    await idle(h);
    assert.equal(h.provider.turns[1]?.sessionId, 'sess-1');
    const usage = await h.services.usage.summary({ by: 'role' });
    assert.equal(usage[0]?.inputTokens, 25);
  });

  it('refuses a disabled pinned account and falls back to the oldest error when every account cools down', async () => {
    await open({}, 'tmux');
    const pinned = await addAccount(h, 'pinned');
    await h.services.accounts.update(pinned.id, { enabled: false });
    await h.services.settings.update('orchestrator', { account: pinned.id });
    await h.orchestrator.tick();
    const refused = await h.orchestrator.status();
    assert.equal(refused.state, 'failed');
    assert.match(String(refused.error), /account pinned is disabled/);
    assert.equal(h.tmux.sessions.length, 0);

    await h.services.settings.update('orchestrator', { account: null });
    const older = await addAccount(h, 'older');
    const newer = await addAccount(h, 'newer');
    await h.services.accounts.setError(older.id, 'rate limited');
    h.clock.advance(60_000);
    await h.services.accounts.setError(newer.id, 'rate limited');
    await h.orchestrator.startSession({ by: 'user:admin' });
    assert.equal(h.provider.builds[0]?.account?.id, older.id);
  });

  it('continues a tmux conversation only under the account that holds it', async () => {
    await open({}, 'tmux');
    const first = await addAccount(h, 'a');
    await h.orchestrator.tick();
    h.clock.advance(5 * MIN);
    h.tmux.state.alive = false;
    await h.orchestrator.tick();
    assert.ok(h.tmux.sessions[1]?.argv.includes('--continue'));
    assert.equal(h.provider.builds[1]?.account?.id, first.id);

    await h.services.accounts.update(first.id, { enabled: false });
    await addAccount(h, 'b');
    h.clock.advance(5 * MIN);
    h.tmux.state.alive = false;
    await h.orchestrator.tick();
    assert.ok(
      !h.tmux.sessions[2]?.argv.includes('--continue'),
      "the other account's home has no conversation"
    );
  });

  it('refuses a nudge while the orchestrator is stopped or disabled, without running a turn', async () => {
    await open();
    await h.orchestrator.tick();
    await idle(h);
    await h.orchestrator.stopSession({ by: 'user:admin' });
    await assert.rejects(
      h.orchestrator.nudge({ by: 'user:admin' }),
      /stopped by hand/
    );
    await h.orchestrator.startSession({ by: 'user:admin' });
    await idle(h);
    await h.services.settings.update('orchestrator', { enabled: false });
    await assert.rejects(
      h.orchestrator.nudge({ by: 'user:admin', text: 'hi' }),
      /disabled/
    );
    await postRequest(h, 'while disabled');
    await settle();
    const turns = h.provider.turns.length;
    await settle();
    assert.equal(h.provider.turns.length, turns, 'events start no turn either');
  });

  it('keeps the output and exit status of a session that exits at once', async () => {
    await open({}, 'tmux');
    await h.orchestrator.tick();
    Object.assign(h.tmux.state, {
      dead: true,
      exitStatus: 1,
      pane: 'Invalid API key · run /login\n\nPane is dead\n',
    });
    h.clock.advance(5000);
    await h.orchestrator.tick();
    const status = await h.orchestrator.status();
    assert.equal(status.state, 'failed');
    assert.equal(status.active, true);
    assert.equal(
      status.error,
      'the session exited right after it started with status 1: Invalid API key · run /login'
    );
    assert.equal(
      h.tmux.state.alive,
      false,
      'the kept pane is closed once read'
    );
    const pane = await h.orchestrator.pane();
    assert.match(pane.text, /Invalid API key/);
  });

  it("reads the chat view of an ended session with that session's provider", async () => {
    await open({}, 'tmux');
    await h.orchestrator.tick();
    const rule = '─'.repeat(40);
    Object.assign(h.tmux.state, {
      dead: true,
      exitStatus: 1,
      pane: `⏺ Bye.\n\n${rule}\n❯ \n${rule}\n  ? for shortcuts\n`,
    });
    h.clock.advance(5000);
    await h.orchestrator.tick();
    assert.equal(h.tmux.state.alive, false);
    const chat = await h.orchestrator.pane({ view: 'chat' });
    assert.equal(chat.text, '⏺ Bye.');

    const { runtime } = h.orchestrator;
    const getProvider = runtime.getProvider;
    runtime.getProvider = () => {
      throw new Error('unknown provider');
    };
    try {
      const unknown = await h.orchestrator.pane({ view: 'chat' });
      assert.match(unknown.text, /\? for shortcuts/, 'kept unfiltered');
    } finally {
      runtime.getProvider = getProvider;
    }
  });

  it("records a tmux session's tokens from its transcripts, once per message and not from before it started", async () => {
    await using config = await mkdtempDisposable(
      join(tmpdir(), 'vsp-transcripts-')
    );
    const configDir = config.path;
    await open({ interactiveEnv: { CLAUDE_CONFIG_DIR: configDir } }, 'tmux');
    const dir = join(
      configDir,
      'projects',
      h.paths.orchestrator.replaceAll(/[^a-zA-Z0-9]/g, '-')
    );
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'old.jsonl'), transcriptLine('m_old', 1000));
    await h.orchestrator.tick();
    await appendFile(
      join(dir, 'old.jsonl'),
      transcriptLine('m_1', 10) + transcriptLine('m_1', 10)
    );
    await writeFile(
      join(dir, 'new.jsonl'),
      `${transcriptLine('m_2', 20)}{"partial`
    );
    h.clock.advance(10_000);
    await h.orchestrator.tick();
    await appendFile(
      join(dir, 'new.jsonl'),
      ` line"}\n${transcriptLine('m_2', 20)}${transcriptLine('m_3', 30)}`
    );
    h.clock.advance(10_000);
    await h.orchestrator.tick();
    const usage = await h.services.usage.summary({ by: 'role' });
    assert.equal(usage[0]?.key, 'orchestrator');
    assert.equal(usage[0]?.inputTokens, 60);
  });

  it("keeps the owner's status line when orchestrator.statusLine is off", async () => {
    await open({}, 'tmux');
    await h.orchestrator.tick();
    const file = h.provider.builds.at(-1)?.statusLine?.file;
    assert.ok(file, 'on by default');
    await writeFile(file, '{}');

    await h.services.settings.update('orchestrator', { statusLine: false });
    await h.orchestrator.restart({ by: 'user:admin' });
    assert.equal(h.provider.builds.at(-1)?.statusLine, null);
    await assert.rejects(
      stat(file),
      { code: 'ENOENT' },
      'the last status line file is gone'
    );
  });

  it("never records the last session's status line under the next session's account", async () => {
    await open({ readUsageWindows: readStatusLineWindows }, 'tmux');
    const first = await addAccount(h, 'a');
    await h.orchestrator.tick();
    const file = join(h.paths.orchestrator, '.vespiary', 'status-line.json');
    /** @param {number} used */
    const statusLine = used =>
      writeFile(
        file,
        JSON.stringify({
          observedAt: h.clock.now(),
          windows: [
            {
              kind: 'session',
              usedPercent: used,
              resetsAt: null,
              windowMinutes: 300,
            },
          ],
        })
      );
    await statusLine(100);
    h.clock.advance(2 * MIN);
    await h.orchestrator.tick();
    const full = await h.services.usageWindows.get({
      provider: 'claude',
      accountId: first.id,
    });
    assert.equal(full?.windows[0]?.usedPercent, 100);

    await h.services.accounts.update(first.id, { enabled: false });
    const second = await addAccount(h, 'b');
    h.clock.advance(5 * MIN);
    h.tmux.state.alive = false;
    await h.orchestrator.tick();
    assert.equal(h.provider.builds.at(-1)?.account?.id, second.id);
    h.clock.advance(2 * MIN);
    await h.orchestrator.tick();
    const stale = await h.services.usageWindows.get({
      provider: 'claude',
      accountId: second.id,
    });
    assert.equal(stale, null);

    await statusLine(12);
    h.clock.advance(2 * MIN);
    await h.orchestrator.tick();
    const fresh = await h.services.usageWindows.get({
      provider: 'claude',
      accountId: second.id,
    });
    assert.equal(fresh?.windows[0]?.usedPercent, 12);
  });
});
