import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, it } from 'node:test';

import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { createCodexAdapter } from '#providers/codex/index.mjs';

import { classifyCapture } from '../classifier.mjs';
import { nudgeText } from '../messages.mjs';
import { ADVERSARIAL_PANES } from './fixtures/adversarial-panes.mjs';
import {
  createHarness,
  READY_PANE,
  DIALOG_PANE,
  settle,
} from './fixtures/fakes.mjs';

const MIN = 60_000;
const claude = createClaudeAdapter().paneHints;
const codex = createCodexAdapter().paneHints;

/** @param {string} name - Captured pane */
const pane = name =>
  readFileSync(new URL(`fixtures/panes/${name}.txt`, import.meta.url), 'utf8');

it('gives each styled pane one diagnosis', () => {
  for (const [name, state] of Object.entries({
    'claude-ghost': 'ghost-suggestion',
    'claude-draft': 'human-draft',
    'claude-typed-input': 'human-draft',
    'claude-idle-status-line': 'idle-empty',
    'claude-limit-newest': 'usage-limit',
    'claude-limit-then-reply': 'idle-empty',
    'claude-working-spinner': 'working',
    'claude-login-method': 'login/setup',
    'claude-trust': 'login/setup',
    'claude-select-unknown': 'dialog',
    'claude-fullscreen-renderer': 'dialog',
    'claude-security-notes': 'dialog',
    'codex-login': 'login/setup',
    'codex-trust': 'login/setup',
    'codex-idle-composer': 'idle-empty',
    'codex-working': 'working',
  })) {
    const hints = name.startsWith('codex') ? codex : claude;
    const result = classifyCapture(pane(name), hints, 0);
    assert.equal(result.state, state, name);
    assert.equal(result.safe, name === 'claude-security-notes', name);
  }
  const zero = pane('codex-idle-composer').replace('98%', '0%');
  assert.equal(classifyCapture(zero, codex, 0).state, 'context-full');
  const compaction = classifyCapture('✻ Compacting conversation…', claude, 0);
  assert.equal(compaction.state, 'context-full');
  const prompt = classifyCapture(
    'Something changed.\nPress Enter to continue…',
    claude,
    0
  );
  assert.equal(prompt.state, 'dialog');
  assert.equal(prompt.safe, false);
  const history =
    '> prior request\n⏺ Reply\nDo you want to proceed?\n ❯ 1. Yes\n   2. No';
  assert.equal(classifyCapture(history, claude, 0).state, 'dialog');
  for (const { lines } of Object.values(ADVERSARIAL_PANES)) {
    assert.equal(classifyCapture(lines.join('\n'), claude, 0).safe, false);
  }
});

/** @typedef {Awaited<ReturnType<typeof createHarness>>} Harness */
/** @param {Harness} h - Session */
const request = h =>
  h.services.requests.post({
    source: 'cli',
    text: 'status?',
    fromLabel: 'owner',
  });

/** @type {Harness} */
let h;
/** @param {boolean} [retry] - Resume after a cap */
const fix = (retry = false) => h.orchestrator.doctor.run({ fix: true, retry });
beforeEach(async () => {
  h = await createHarness();
  h.provider.paneHints = claude;
  await h.orchestrator.start();
  await h.orchestrator.tick();
});
afterEach(async () => {
  await h.close();
});

it('backs off on its own timer, independent of guard ticks', async t => {
  await h.orchestrator.stop();
  t.mock.timers.enable({ apis: ['setInterval'] });
  await h.orchestrator.start();
  /** Advance the scheduler and the service clock together. */
  const step = async () => {
    h.clock.advance(MIN / 2);
    t.mock.timers.tick(MIN / 2);
    await settle();
  };
  await step();
  assert.equal(h.orchestrator.doctor.status?.state, 'idle-empty');
  h.tmux.state.pane = DIALOG_PANE;
  await step();
  assert.equal(h.countOf('alert'), 0);
  await step();
  assert.equal(h.countOf('alert'), 1);
  await h.orchestrator.stop();
  await step();
  assert.equal(h.countOf('alert'), 1);
});

it('abandons a remedy if a draft appears while acquiring the writer lock', async () => {
  h.tmux.captures.push(pane('claude-security-notes'));
  h.tmux.state.pane = pane('claude-draft');
  const changed = await fix();
  assert.equal(changed.applied, false);
  assert.deepEqual(h.tmux.typed, []);
  assert.equal(h.tmux.state.kills, 0);
});

it('refuses to recover a manual stop or a newly disabled session', async () => {
  await h.orchestrator.stopSession({ by: 'owner' });
  await assert.rejects(fix());
  await h.orchestrator.startSession({ by: 'owner' });
  await h.services.settings.update('orchestrator', { enabled: false });
  await assert.rejects(fix());
});

it('previews without a write, confirms a wake over a ghost and audits both hashes', async () => {
  await request(h);
  h.tmux.state.pane = pane('claude-ghost');
  const first = await fix();
  assert.equal(first.action, null);
  assert.equal(first.stuck, null);
  h.clock.advance(5 * MIN);
  const preview = await h.orchestrator.doctor.run();
  assert.equal(preview.action, 'wake');
  assert.deepEqual(h.tmux.typed, []);
  const sent = await fix();
  assert.equal(sent.history.length, 2);
  assert.equal(sent.lastAction?.outcome, 'submitted');
  assert.deepEqual(h.tmux.typed.at(-1), ['Enter']);
  const logs = await h.services.audit.list({});
  const row = logs.find(item => item.action === 'orchestrator.doctor');
  assert.equal(row?.data.before, sent.hash);
  assert.equal(row?.data.after, sent.lastAction?.after);
  assert.notEqual(row?.data.before, row?.data.after);
});

it('clears only a complete automatic wake after a minute', async () => {
  const r = await request(h);
  const line = nudgeText({
    jobs: [],
    requests: [{ id: r.id, title: '' }],
    approvals: [],
  });
  h.tmux.state.pane = `> ${line}`;
  const first = await fix();
  assert.equal(first.state, 'own-nudge-unsent');
  h.clock.advance(MIN - 1);
  await fix();
  assert.deepEqual(h.tmux.typed, []);
  h.clock.advance(1);
  const sent = await fix();
  assert.equal(sent.lastAction?.outcome, 'submitted');
  assert.deepEqual(h.tmux.typed, [['C-u'], line, ['Enter']]);
});

it('never sends a second copy if Enter fails during recovery', async () => {
  const r = await request(h);
  const line = nudgeText({
    jobs: [],
    requests: [{ id: r.id, title: '' }],
    approvals: [],
  });
  h.tmux.state.pane = `> ${line}`;
  const send = h.tmux.sendKeys;
  h.tmux.sendKeys = async (...keys) => {
    if (keys[0] === 'Enter') {
      h.tmux.typed.push(keys);
    } else {
      await send(...keys);
    }
  };
  await fix();
  h.clock.advance(MIN);
  const failed = await fix();
  assert.equal(failed.lastAction?.outcome, 'unconfirmed');
  h.clock.advance(MIN);
  await fix();
  await h.orchestrator.tick();
  assert.deepEqual(h.tmux.typed, [
    ['C-u'],
    line,
    ['Enter'],
    ['Enter'],
    ['Enter'],
  ]);
});

it('reports a draft after five minutes and never touches it', async () => {
  h.tmux.state.pane = pane('claude-draft');
  await fix();
  assert.equal(h.countOf('alert'), 0);
  h.clock.advance(5 * MIN);
  await fix();
  h.clock.advance(61 * MIN);
  await fix();
  assert.equal(h.countOf('alert'), 1);
  assert.equal(h.tmux.state.kills, 0);
  assert.deepEqual(h.tmux.typed, []);
});

it('quotes the permission dialog and only continues the exact security notes', async () => {
  h.tmux.state.pane = DIALOG_PANE;
  const report = await fix();
  const alert = h.recorded.find(e => e.type === 'alert');
  assert.match(String(alert?.data.text), /stuck: dialog/);
  assert.doesNotMatch(String(alert?.data.text), /Do you want to proceed/);
  assert.match(report.captures.join(' '), /Do you want to proceed/);
  assert.deepEqual(h.tmux.typed, []);
  h.tmux.state.pane = pane('claude-security-notes');
  await fix();
  assert.deepEqual(h.tmux.typed, [['Enter']]);
});

it('requires three unreadable checks and resumes context-full sessions', async () => {
  h.tmux.state.pane = '';
  await fix();
  await fix();
  assert.equal(h.tmux.state.kills, 0);
  await fix();
  assert.equal(h.tmux.state.kills, 1);
  h.clock.advance(MIN);
  h.tmux.state.pane = '⎿ Context window full\n> ';
  const full = await fix();
  assert.equal(full.state, 'context-full');
  assert.equal(h.tmux.state.kills, 2);
  assert.ok(h.tmux.sessions.at(-1)?.argv.includes('--continue'));
});

it('recovers exits and missing sessions but never on a follower', async () => {
  h.tmux.state.pane =
    'Invalid API key · run /login\n--password hunter42\n\nPane is dead\n';
  h.tmux.state.dead = true;
  h.tmux.state.exitStatus = 1;
  h.leader.value = false;
  await assert.rejects(fix());
  assert.equal(h.tmux.state.kills, 0);
  h.leader.value = true;
  const crash = await fix();
  assert.equal(crash.state, 'crashed');
  assert.equal(h.tmux.state.kills, 1);
  h.tmux.state.alive = false;
  h.clock.advance(MIN);
  const gone = await fix();
  assert.equal(gone.state, 'tmux-missing');
  assert.equal(h.tmux.sessions.length, 3);
});

it('latches after three attempts even across a daemon restart and an hour', async () => {
  const notes = pane('claude-security-notes');
  h.tmux.state.pane = notes;
  await fix();
  await fix();
  assert.equal(h.tmux.typed.length, 1);
  for (let i = 0; i < 3; i++) {
    h.clock.advance(MIN);
    await fix();
  }
  assert.equal(h.tmux.typed.length, 3);
  assert.equal(h.orchestrator.doctor.status?.paused, true);
  await h.orchestrator.stop();
  await h.orchestrator.start();
  h.clock.advance(61 * MIN);
  await fix();
  assert.equal(h.countOf('alert'), 1);
  const cap = h.recorded.find(e => e.data.kind === 'orchestrator.doctor.cap');
  assert.match(String(cap?.data.text), /Recovery paused/);
  assert.doesNotMatch(String(cap?.data.text), /Press Enter to continue/);
  const report = await h.orchestrator.doctor.run();
  assert.match(report.captures.join(' '), /Press Enter to continue/);
  assert.equal(h.tmux.typed.length, 3);
  await fix(true);
  assert.equal(h.tmux.typed.length, 4);
  h.tmux.state.pane = READY_PANE;
  await fix();
  assert.equal(h.orchestrator.doctor.status?.paused, false);
});

it('disregards spinner activity after a confirmed wake but honors tool calls', async () => {
  await request(h);
  await h.orchestrator.tick();
  h.tmux.state.pane = pane('claude-working-spinner');
  h.clock.advance(9 * MIN);
  await h.orchestrator.runtime.kvSet('lastToolAt', h.clock.now());
  h.clock.advance(MIN);
  const active = await fix();
  assert.equal(active.stuck, null);
  h.clock.advance(9 * MIN);
  const silent = await fix();
  assert.equal(silent.stuck, 'unresponsive');
  assert.equal(h.tmux.state.kills, 1);
});

it('only considers another provider when explicitly allowed', async () => {
  const target = await h.services.accounts.create({
    label: 'alternate',
    provider: 'codex',
    authKind: 'api_key',
    secret: 'test',
  });
  h.tmux.state.pane = pane('claude-limit-newest');
  const first = await fix();
  assert.equal(first.action, 'alert');
  assert.equal(h.tmux.state.kills, 0);
  await h.services.settings.update('orchestrator', {
    failoverAccounts: [target.id],
  });
  const adapter = { ...h.provider, id: 'codex', paneHints: codex };
  const lookup = /** @param {string} id - Provider */ id =>
    id === 'codex' ? adapter : h.provider;
  h.orchestrator.runtime.getProvider = lookup;
  h.orchestrator.setup.getProvider = lookup;
  const fallback = await fix();
  assert.equal(fallback.lastAction?.outcome, 'started');
  const status = await h.orchestrator.status();
  assert.equal(status.provider, 'codex');
  assert.equal(status.session?.accountId, target.id);
  assert.equal(status.configured.provider, 'claude');
});

it('skips accounts in cooldown and picks the highest healthy weight on login', async () => {
  const accounts = [];
  for (const weight of [1, 5, 10]) {
    const account = await h.services.accounts.create({
      provider: 'claude',
      authKind: 'api_key',
      label: `a${weight}`,
      secret: 'test',
      weight,
    });
    accounts.push(account.id);
  }
  await h.services.accounts.setCooldown(accounts[2], {
    until: h.clock.now() + MIN,
    error: 'limited',
  });
  h.tmux.state.pane = pane('claude-login-method');
  const result = await fix();
  assert.equal(result.action, 'failover');
  assert.equal(h.countOf('alert'), 1);
  assert.equal(h.orchestrator.runtime.session?.accountId, accounts[1]);
  h.tmux.state.pane = pane('claude-limit-newest');
  h.clock.advance(MIN - 1);
  await fix();
  assert.equal(h.orchestrator.runtime.session?.accountId, accounts[1]);
  h.clock.advance(1);
  await fix();
  assert.equal(h.orchestrator.runtime.session?.accountId, accounts[0]);
  h.tmux.state.pane = pane('claude-limit-newest');
  h.clock.advance(MIN);
  const exhausted = await fix();
  assert.equal(exhausted.action, 'alert');
  assert.equal(h.orchestrator.runtime.session?.accountId, accounts[0]);
});

it('preserves a draft under quoted login instructions with a fallback available', async () => {
  await h.services.accounts.create({
    provider: 'claude',
    authKind: 'api_key',
    label: 'fallback',
    secret: 'test',
  });
  const draft = pane('claude-reply-login-method')
    .replace('❯ ', '❯ my draft')
    .replace('? for shortcuts', '5h 5% · week 26%');
  h.tmux.state.pane = draft;
  const pass = await fix();
  assert.equal(h.tmux.state.kills, 0);
  assert.equal(pass.state, 'human-draft');
  assert.equal(pass.action, null);
  assert.equal(h.tmux.state.pane, draft);
  await h.orchestrator.tick();
  assert.equal(h.orchestrator.runtime.guard.screen, null);
  assert.equal(h.tmux.state.kills, 0);
});

it('reads the recovered pane when the first five probes are inconclusive', async () => {
  h.tmux.state.pane = pane('claude-draft');
  const probe = h.tmux.probe;
  let calls = 0;
  h.tmux.probe = async () => (++calls <= 5 ? { state: 'unknown' } : probe());
  await fix();
  await fix();
  await fix();
  assert.equal(h.tmux.state.kills, 0);
  for (let i = 0; i < 3; i++) {
    h.clock.advance(MIN);
    await fix();
  }
  assert.ok(calls >= 6);
  assert.equal(h.orchestrator.doctor.status?.state, 'human-draft');
  assert.equal(h.orchestrator.doctor.status?.lastAction, null);
  assert.equal(h.tmux.state.pane, pane('claude-draft'));
});

it('preserves a draft in the older rounded Claude composer', async () => {
  h.tmux.state.pane = [
    '⏺ Done.',
    '',
    `╭${'─'.repeat(40)}╮`,
    '│ > my draft                             │',
    `╰${'─'.repeat(40)}╯`,
    '  ? for shortcuts',
  ].join('\n');
  await fix();
  await fix();
  await fix();
  assert.equal(h.tmux.state.kills, 0);
  assert.deepEqual(h.tmux.typed, []);
  const memory = await h.orchestrator.runtime.kvGet('doctor');
  assert.doesNotMatch(JSON.stringify(memory), /my draft/);
});

it('leaves a nonempty unrecognized pane alone after three observations', async () => {
  h.tmux.state.pane = 'unknown composer with private text';
  await fix();
  await fix();
  await fix();
  assert.equal(h.tmux.state.kills, 0);
});

it('excludes composer contents from crash diagnostics too', async () => {
  h.tmux.state.pane = pane('claude-draft');
  h.tmux.state.dead = true;
  await fix();
  const memory = await h.orchestrator.runtime.kvGet('doctor');
  assert.doesNotMatch(JSON.stringify(memory), /refused legal/);
});

it('rechecks the composer on the last probe before killing a blank pane', async () => {
  h.tmux.captures.push('', '', '', '', '');
  h.tmux.state.pane = pane('claude-draft');
  await fix();
  await fix();
  const pass = await fix();
  assert.equal(h.tmux.state.kills, 0);
  assert.equal(pass.lastAction?.outcome, 'changed');
});

it('requires a live login screen before switching accounts', async () => {
  await h.services.accounts.create({
    provider: 'claude',
    authKind: 'api_key',
    label: 'fallback',
    secret: 'test',
  });
  h.tmux.state.pane =
    '⏺ The sign-in screen says:\n  Paste code here if prompted >';
  const pass = await fix();
  assert.equal(pass.action, 'alert');
  assert.equal(h.tmux.state.kills, 0);
});
