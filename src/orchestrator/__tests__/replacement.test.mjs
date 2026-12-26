import assert from 'node:assert/strict';
import { afterEach, beforeEach, it } from 'node:test';

import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { createCodexAdapter } from '#providers/codex/index.mjs';
import { reviewedAccount } from '#test/terms.mjs';

import { queueMessage, queuedMessages } from '../wake-events.mjs';
import { createHarness, createFakeProvider } from './fixtures/fakes.mjs';
import { drafts, logins } from './fixtures/login-panes.mjs';
import { paneFixture as fixture } from './fixtures/pane-fixture.mjs';

/** @import { Account } from '#services/types.d.ts' */

const MIN = 60_000;

const NOTICE =
  "> go on\n  ⎿  You've hit your weekly limit · resets 9pm (UTC)\n\n";

const MENU =
  'What do you want to do?\n\n❯ 1. Stop and wait for limit to reset\n  2. Upgrade your plan\n\nEnter to confirm · Esc to cancel\n';

/** @type {Awaited<ReturnType<typeof createHarness>>} */
let h;
/** @type {Account} */
let first;
/** @type {Account} */
let other;

/**
 * @param {string} label
 * @returns {Promise<Account>}
 */
const account = label =>
  reviewedAccount(h.services, {
    provider: 'claude',
    label,
    authKind: 'api_key',
    secret: 'test',
  });

const current = async () => {
  const status = await h.orchestrator.status();
  return { id: status.session?.accountId, error: status.error };
};

const limit = () =>
  h.services.accounts.setCooldown(first.id, {
    until: h.clock.now() + 24 * 60 * MIN,
    error: 'usage limit',
  });

const waitAlerts = () =>
  h.recorded.filter(
    event =>
      event.type === 'alert' &&
      event.data?.kind === 'orchestrator.account_waiting'
  );

beforeEach(async () => {
  const provider = createFakeProvider();
  provider.paneHints = createClaudeAdapter().paneHints;
  h = await createHarness({ provider });
  await h.services.settings.update('orchestrator', {
    enabled: true,
    mode: 'tmux',
  });
  first = await account('first');
  await h.orchestrator.start();
  await h.orchestrator.tick();
  other = await account('other');
});

afterEach(() => h.close());

for (const [name, menu] of [
  ['the menu', MENU],
  [
    'an unnumbered menu that can continue by itself',
    'What do you want to do?\n\n  Wait here, then continue automatically at 9pm\n❯ Stop and wait for limit to reset\n\nEnter to confirm · Esc to cancel\n',
  ],
]) {
  it(`leaves ${name} Claude Code opens on a usage limit`, async () => {
    h.tmux.state.pane = `${NOTICE}${menu}`;
    await h.orchestrator.tick();
    await h.orchestrator.tick();
    const moved = await current();
    assert.deepEqual(moved, { id: other.id, error: null });
    assert.deepEqual(h.tmux.typed, [], 'nothing answers the menu');
  });
}

for (const [name, pane] of [
  [
    'an approval under a quoted limit menu',
    `⏺ It shows:\n${MENU}\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n\nEnter to confirm · Esc to cancel\n`,
  ],
  [
    'another choice under a quoted limit menu',
    `⏺ It shows:\n  Stop and wait for limit to reset\n\nWhich branch?\n❯ 1. main\n  2. next\n\nEnter to confirm · Esc to cancel\n`,
  ],
]) {
  it(`waits for ${name}`, async () => {
    h.tmux.state.pane = pane;
    await limit();
    await h.orchestrator.tick();
    const kept = await current();
    assert.deepEqual(kept, {
      id: first.id,
      error: 'Account change is waiting: dialog or selection open',
    });
  });
}

it('replaces a session that holds only its own unsent wake, and sends it to the next one', async () => {
  const { runtime } = h.orchestrator;
  const { sendKeys } = h.tmux;
  h.tmux.sendKeys = async () => {};
  const line = `deliver this ${'x'.repeat(2000)}`;
  await queueMessage(runtime, { line });
  await h.orchestrator.tick();
  const prompt = h.tmux.state.pane.trimEnd().split('\n').at(-1);
  assert.match(String(prompt), /^> \[Pasted Content \d+ chars\]$/);

  h.tmux.state.pane = `${NOTICE}${prompt}\n`;
  await limit();
  h.tmux.sendKeys = sendKeys;
  await h.orchestrator.tick();
  const moved = await current();
  assert.deepEqual(moved, { id: other.id, error: null });
  const saved = await queuedMessages(runtime);
  assert.equal(saved[0]?.line, line);
  h.tmux.typed.length = 0;
  await h.orchestrator.tick();
  const [sent] = h.tmux.typed;
  assert.ok(typeof sent === 'object' && 'paste' in sent);
  assert.ok(sent.paste.includes(line));
});

it('keeps its own unsent wake once someone edits it', async () => {
  h.tmux.sendKeys = async () => {};
  await queueMessage(h.orchestrator.runtime, { line: 'deliver this' });
  await h.orchestrator.tick();
  assert.match(h.tmux.state.pane, /> .*deliver this/);
  h.tmux.state.pane = `${h.tmux.state.pane.trimEnd()} and my note\n`;
  await limit();
  await h.orchestrator.tick();
  const kept = await current();
  assert.equal(kept.id, first.id);
  assert.match(String(kept.error), /draft in prompt/);
});

it('keeps an unsent direct message and alerts once while it holds the change', async () => {
  h.tmux.sendKeys = async () => {};
  await assert.rejects(
    h.orchestrator.nudge({ by: 'admin', text: 'check the release' }),
    /Delivery uncertain/
  );
  const { outstanding } = h.orchestrator.runtime.guard;
  assert.equal(outstanding?.kind, 'direct');
  h.tmux.state.pane = `${NOTICE}> check the release\n`;
  await limit();
  await h.orchestrator.tick();
  assert.equal(waitAlerts().length, 0);
  for (let pass = 0; pass < 3; pass++) {
    h.clock.advance(5 * MIN);
    await h.orchestrator.tick();
  }
  const kept = await current();
  assert.equal(kept.id, first.id);
  assert.match(String(kept.error), /draft in prompt/);
  assert.equal(waitAlerts().length, 1);
  const match = { kind: 'orchestrator.account_waiting' };
  const asks = await h.services.eventsLog.hasFreshAlert(match);
  assert.equal(asks, true);
  h.tmux.state.pane = '> \n';
  await h.orchestrator.tick();
  const moved = await current();
  assert.deepEqual(moved, { id: other.id, error: null });
  const left = await h.services.eventsLog.hasFreshAlert(match);
  assert.equal(left, false);
});

it('keeps text typed while the old session is being ended', async () => {
  const { usage } = h.orchestrator.tmuxDriver;
  const collect = usage.collect.bind(usage);
  usage.collect = async () => {
    h.tmux.state.pane = '> typed just now\n';
    return collect();
  };
  await limit();
  await h.orchestrator.tick();
  const kept = await current();
  assert.equal(kept.id, first.id);
  assert.match(String(kept.error), /draft in prompt/);
  assert.equal(h.tmux.state.kills, 0);
});

const codexLogin = '  1. Sign in with ChatGPT\n  2. Provide your own API key\n';
const claudeLogin =
  'Select login method:\n  1. Claude account with subscription\n  2. Anthropic Console account\n';

for (const [adapter, options, draft] of /** @type {const} */ ([
  [createCodexAdapter, codexLogin, '› my careful draft'],
  [createCodexAdapter, codexLogin, '› 1. Review the build'],
  [createClaudeAdapter, claudeLogin, '❯ my careful draft'],
  [createClaudeAdapter, claudeLogin, '❯ 2. Review the build'],
])) {
  it(`keeps ${draft} below quoted sign-in options on failover`, async () => {
    h.provider.paneHints = adapter().paneHints;
    h.tmux.state.pane = `• The CLI asks:\n${options}\n${draft}\n`;
    await limit();
    await h.orchestrator.tick();
    const kept = await current();
    assert.deepEqual(kept, {
      id: first.id,
      error: 'Account change is waiting: no readable prompt',
    });

    assert.equal(h.tmux.state.kills, 0);
    h.tmux.state.pane =
      adapter === createCodexAdapter
        ? fixture('codex-login')
        : fixture('claude-login-method');
    await h.orchestrator.tick();
    const moved = await current();
    assert.equal(moved.id, other.id);
  });
}

for (const [adapter, name, pane] of drafts) {
  it(`preserves multiline drafts on failover (${name})`, async () => {
    h.provider.paneHints = adapter().paneHints;
    h.tmux.state.pane = pane;
    await h.orchestrator.tick();
    const accountState = await h.services.accounts.get(first.id);
    assert.equal(accountState.lastError, null);
    await limit();
    await h.orchestrator.tick();
    const kept = await current();
    assert.equal(kept.id, first.id);
    assert.equal(h.tmux.state.kills, 0);
  });
}

for (const [adapter, name, pane] of logins) {
  it(`fails over from a complete login screen (${name})`, async () => {
    h.provider.paneHints = adapter().paneHints;
    h.tmux.state.pane = pane;
    await limit();
    await h.orchestrator.tick();
    const moved = await current();
    assert.equal(moved.id, other.id);
  });

  it(`records sign-out on confirmed login and fails over (${name})`, async () => {
    h.provider.paneHints = adapter().paneHints;
    h.tmux.state.pane = `${pane}  Unfinished draft`;
    await h.orchestrator.tick();
    const before = await h.services.accounts.get(first.id);
    assert.equal(before.lastError, null);
    const status = await h.orchestrator.status();
    assert.equal(status.screen, 'login');
    h.tmux.state.pane = pane;
    await h.orchestrator.tick();
    const after = await h.services.accounts.get(first.id);
    assert.equal(after.lastError, 'Not signed in');
    assert.equal(h.tmux.sessions.length, 1);
    await h.orchestrator.tick();
    const moved = await current();
    assert.equal(moved.id, other.id);
  });
}
