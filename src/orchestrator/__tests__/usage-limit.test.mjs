import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { createCodexAdapter } from '#providers/codex/index.mjs';
import { reviewedAccount } from '#test/terms.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createOrchestrator } from '../controller.mjs';
import { queueMessage } from '../wake-events.mjs';
import { failNextTurns } from './delivery-helpers.mjs';
import { createFakeProvider, createHarness } from './fixtures/fakes.mjs';
import { paneFixture } from './fixtures/pane-fixture.mjs';

/** @import { Orchestrator } from '../controller.mjs' */
/** @import { Account } from '#services/models.d.ts' */
/** @import { HumanRequest } from '#services/request-types.d.ts' */
/** @import { PaneHints } from '#providers/types.d.ts' */
/** @import { TestContext } from 'node:test' */

const TICK = 10_000;
const MIN = 60_000;
const START = Date.UTC(2026, 0, 1, 10);

const CODEX_NOTICE = "■ You've hit your usage limit. Try again in 5 minutes.";

/**
 * A Codex pane whose newest prompt was refused.
 * @param {string[]} prompts
 * @returns {string}
 */
const refusedPane = (...prompts) =>
  [
    ...prompts.flatMap(prompt => [`› ${prompt}`, '', CODEX_NOTICE, '']),
    '› \x1b[2mAsk Codex to do anything\x1b[0m',
    '  ⏎ send   ⇧⏎ newline   ⌃T transcript   ⌃C quit',
    '  100% context left',
  ].join('\n');

/**
 * A Claude pane whose newest prompt was refused, with an open dialog.
 *
 * @returns {string}
 */
const limitPane = (/** @type {string} */ dialog) =>
  `> go on\n  ⎿  You've hit your session limit · resets 3pm (UTC)\n\n${dialog}\n\nEnter to confirm · Esc to cancel\n`;

const LIMIT_MENU =
  'What do you want to do?\n\n❯ 1. Stop and wait for limit to reset\n  2. Upgrade your plan';

/** @type {Awaited<ReturnType<typeof createHarness>>} */
let h;

afterEach(() => h.close());

/**
 * @param {string} label
 * @returns {Promise<Account>}
 */
const account = label =>
  reviewedAccount(h.services, {
    provider: 'claude',
    label,
    authKind: 'api_key',
    secret: 'sk-test',
  });

/**
 * @param {string} id
 * @returns {Promise<number | null>}
 */
const cooldownOf = async id => {
  const { cooldownUntil } = await h.services.accounts.get(id);
  return cooldownUntil;
};

const typedLines = () =>
  h.tmux.typed.filter(entry => typeof entry === 'string');

const paused = async () => {
  const status = await h.orchestrator.status();
  return status.usageLimited;
};

/**
 * Whether an alert still says the orchestrator is paused.
 *
 * @returns {Promise<boolean>}
 */
const limitAlert = () =>
  h.services.eventsLog.hasFreshAlert({ kind: 'orchestrator.usage_limited' });

/**
 * @param {string} [text]
 * @returns {Promise<HumanRequest>}
 */
const postRequest = (text = 'What is the status?') =>
  h.services.requests.post({ text, source: 'mcp', fromLabel: 'worker' });

/**
 * Starts a session in tmux on one account.
 * @param {PaneHints} hints
 * @returns {Promise<Account>}
 */
const openPane = async hints => {
  const provider = createFakeProvider();
  provider.paneHints = hints;
  h = await createHarness({ provider });
  h.clock.set(START);
  await h.services.settings.update('orchestrator', { mode: 'tmux' });
  const only = await account('only');
  await h.orchestrator.start();
  await h.orchestrator.tick();
  return only;
};

/** One guard pass and the headless turn it starts. */
const pass = async () => {
  await h.orchestrator.tick();
  await waitUntil(() => !h.orchestrator.headless.running, {
    what: 'turn to end',
  });
};

/**
 * How many headless turns ran.
 *
 * @returns {number}
 */
const turns = () => h.provider.turns.length;

/**
 * Runs headless turns that fail with each error in order, then succeed.
 * @param {string[]} errors
 * @returns {Promise<Account>}
 */
const openHeadless = async errors => {
  const provider = createFakeProvider({ interactive: false });
  failNextTurns(provider, errors);
  h = await createHarness({ provider });
  h.clock.set(START);
  // Only the manual clock may wake it.
  h.orchestrator.headless.wakeDebounceMs = 60 * MIN;
  await h.services.settings.update('orchestrator', { mode: 'headless' });
  const only = await account('only');
  await h.orchestrator.start();
  await pass();
  return only;
};

/**
 * Stops the orchestrator and starts a new one, as a daemon restart does.
 * @param {TestContext} t
 * @returns {Promise<{next: Orchestrator, provider: ReturnType<typeof
 * createFakeProvider>}>}
 */
const restartDaemon = async t => {
  await h.orchestrator.stop();
  const provider = createFakeProvider({ interactive: false });
  const next = createOrchestrator({
    ctx: h.ctx,
    tmux: h.tmux,
    getProvider: () => provider,
    tickMs: 0,
    wakeDebounceMs: 60 * MIN,
  });
  t.after(() => next.stop());
  await next.start();
  return { next, provider };
};

describe('usage limits in the pane', () => {
  for (const provider of ['claude', 'codex']) {
    it(`keeps the first ${provider} reset while its notice stays on screen`, async () => {
      const claude = provider === 'claude';
      const claudePane = await paneFixture('claude-five-hour');
      const only = await openPane(
        (claude ? createClaudeAdapter() : createCodexAdapter()).paneHints
      );
      const reset = START + (claude ? 300 : 5) * MIN;
      h.tmux.state.pane = claude ? claudePane : refusedPane('check the queue');
      await h.orchestrator.tick();
      h.clock.advance(MIN);
      await h.orchestrator.tick();
      const limited = await paused();
      assert.equal(limited?.resetsAt, reset);

      h.clock.set(reset + MIN);
      await h.orchestrator.tick();
      const until = await cooldownOf(only.id);
      assert.equal(until, reset);
      assert.equal(typedLines().length, 1);
      assert.match(String(typedLines()[0]), /usage limit should have reset/);
    });
  }

  it('waits again when the retry is refused with the same words', async () => {
    const only = await openPane(createCodexAdapter().paneHints);
    h.tmux.state.pane = refusedPane('check the queue');
    await h.orchestrator.tick();
    h.clock.advance(5 * MIN);
    await h.orchestrator.tick();
    const [retry] = typedLines();
    assert.ok(retry);

    h.clock.advance(MIN);
    h.tmux.state.pane = refusedPane('check the queue', String(retry));
    await h.orchestrator.tick();
    const until = await cooldownOf(only.id);
    assert.equal(until, h.clock.now() + 5 * MIN);
    h.clock.advance(4 * MIN);
    await h.orchestrator.tick();
    assert.equal(typedLines().length, 1);
    h.clock.advance(MIN);
    await h.orchestrator.tick();
    assert.equal(typedLines().length, 2);
  });

  it('goes on when the retry is answered between two passes', async () => {
    await openPane(createCodexAdapter().paneHints);
    h.tmux.state.pane = refusedPane('check the queue');
    await h.orchestrator.tick();
    h.clock.advance(5 * MIN);
    await h.orchestrator.tick();
    const [retry] = typedLines();
    assert.ok(retry);

    h.tmux.state.pane = refusedPane('check the queue', String(retry)).replace(
      new RegExp(`${CODEX_NOTICE}(?![^]*${CODEX_NOTICE})`, 'u'),
      '• Nothing to do.'
    );
    h.clock.advance(TICK);
    await h.orchestrator.tick();
    const early = await paused();
    assert.ok(early, 'one pass can still be a redraw');
    h.clock.advance(TICK);
    await h.orchestrator.tick();
    const over = await paused();
    assert.equal(over, null);
    await h.services.eventsLog.sweepAlerts();
    const alerted = await limitAlert();
    assert.equal(alerted, false);

    await queueMessage(h.orchestrator.runtime, { line: 'waited' });
    h.clock.advance(TICK);
    await h.orchestrator.tick();
    assert.match(String(typedLines().at(-1)), /waited/);
  });

  it('continues the conversation after the reset when the limit menu is open', async () => {
    const reset = START + 300 * MIN;
    const only = await openPane(createClaudeAdapter().paneHints);
    h.tmux.state.pane = limitPane(LIMIT_MENU);
    await postRequest();
    for (h.clock.set(START); h.clock.now() < reset; h.clock.advance(30 * MIN)) {
      await h.orchestrator.tick();
    }
    assert.equal(h.tmux.sessions.length, 1);
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 2);
    const resumed = h.provider.builds.at(-1);
    assert.equal(resumed?.resume, true);
    assert.match(String(resumed?.initialPrompt), /Open requests \(1\)/);
    const status = await h.orchestrator.status();
    assert.equal(status.session?.accountId, only.id);

    // The conversation it continues still ends in the old notice.
    h.tmux.state.pane = limitPane('').replace(/\n\nEnter.*/su, '\n\n> \n');
    await h.orchestrator.tick();
    const free = await cooldownOf(only.id);
    assert.equal(free, reset);

    h.tmux.state.pane = limitPane(LIMIT_MENU);
    h.clock.advance(MIN);
    await h.orchestrator.tick();
    const again = await cooldownOf(only.id);
    assert.equal(again, h.clock.now() + 60 * MIN);
    const waiting = await paused();
    assert.equal(waiting?.resetsAt, null, 'the announced reset has passed');
    h.clock.advance(59 * MIN);
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 2);
    h.clock.advance(MIN);
    await h.orchestrator.tick();
    assert.equal(h.tmux.sessions.length, 3);
    assert.deepEqual(h.tmux.typed, [], 'nothing answers the menu');
  });

  it('says so when another prompt holds the retry back', async () => {
    await openPane(createClaudeAdapter().paneHints);
    h.tmux.state.pane = limitPane('Which branch?\n❯ 1. main\n  2. next');
    for (let tick = 0; tick < 13; tick++) {
      await h.orchestrator.tick();
      h.clock.advance(30 * MIN);
    }
    const alerts = h.recorded.filter(
      event =>
        event.type === 'alert' && event.data.kind === 'orchestrator.prompt'
    );
    assert.equal(alerts.length, 1);
    assert.match(String(alerts[0]?.data.text), /Which branch\?/);
    assert.equal(h.tmux.sessions.length, 1);
    assert.deepEqual(h.tmux.typed, []);
  });

  it('drops the pause when a restart moves to another account', async () => {
    const only = await openPane(createClaudeAdapter().paneHints);
    h.tmux.state.pane = await paneFixture('claude-five-hour');
    await h.orchestrator.tick();
    const limited = await paused();
    assert.ok(limited);
    const alerted = await limitAlert();
    assert.equal(alerted, true);
    const spare = await account('spare');
    const restarted = await h.orchestrator.restart({ by: 'user:admin' });
    assert.equal(restarted.session?.accountId, spare.id);
    assert.equal(restarted.usageLimited, null);
    assert.notEqual(spare.id, only.id);
    const left = await limitAlert();
    assert.equal(left, false);
  });
});

describe('usage limits in headless turns', () => {
  it('retries at a reset minutes away', async () => {
    const only = await openHeadless([
      'Usage limit reached. Try again in 5 minutes.',
    ]);
    await pass();
    const until = await cooldownOf(only.id);
    assert.equal(until, START + 5 * MIN);
    h.clock.advance(4 * MIN);
    await pass();
    assert.equal(turns(), 1);
    h.clock.advance(MIN);
    await pass();
    assert.equal(turns(), 2);
    assert.match(
      String(h.provider.turns[1]?.initialPrompt),
      /usage limit should have reset/
    );
    await pass();
    const limited = await paused();
    assert.equal(limited, null);
  });

  it('keeps retrying while a limit without a reset is refused again', async () => {
    await openHeadless(['Usage limit reached.', 'Usage limit reached.']);
    await pass();
    h.clock.advance(60 * MIN);
    await pass();
    await pass();
    assert.equal(turns(), 2);
    h.clock.advance(59 * MIN);
    await pass();
    assert.equal(turns(), 2);
    h.clock.advance(MIN);
    await pass();
    assert.equal(turns(), 3);
  });

  it('ends the pause when the retry fails for another reason', async () => {
    await openHeadless([
      'Usage limit reached. Try again in 5 minutes.',
      'Connection refused',
    ]);
    await pass();
    await postRequest();
    h.clock.advance(5 * MIN);
    await pass();
    assert.equal(turns(), 2);
    await pass();
    const limited = await paused();
    assert.equal(limited, null);
    const alerted = await limitAlert();
    assert.equal(alerted, false);
    h.clock.advance(20 * MIN);
    await pass();
    assert.equal(turns(), 3);
    assert.match(String(h.provider.turns[2]?.initialPrompt), /request/i);
  });

  it('keeps the conversation when a resumed turn hits the limit', async () => {
    const errors = [''];
    const only = await openHeadless(errors);
    errors.push('Usage limit reached. Try again in 5 minutes.');
    await postRequest();
    h.clock.advance(20 * MIN);
    await pass();
    await pass();
    assert.equal(turns(), 2);
    const until = await cooldownOf(only.id);
    assert.equal(until, h.clock.now() + 5 * MIN);
    h.clock.advance(5 * MIN);
    await pass();
    const [, refused, resumed] = h.provider.turns;
    assert.ok(refused?.sessionId);
    assert.equal(resumed?.sessionId, refused.sessionId);
  });

  it('leaves the pause of a limited account after a daemon restart', async t => {
    const only = await openHeadless([
      'Usage limit reached. Try again in 3 days.',
    ]);
    await pass();
    const spare = await account('spare');
    const { next, provider } = await restartDaemon(t);
    const build = provider.buildHeadlessTurn;
    provider.buildHeadlessTurn = () => {
      provider.buildHeadlessTurn = build;
      throw new Error('could not start');
    };
    await postRequest();
    await next.tick();
    await waitUntil(() => !next.headless.running, { what: 'start to fail' });
    assert.equal(provider.turns.length, 0);
    const failed = await next.status();
    assert.equal(failed.usageLimited, null);
    h.clock.advance(20 * MIN);
    await next.tick();
    await waitUntil(() => !next.headless.running, { what: 'turn to end' });
    assert.equal(provider.turns.length, 1);
    const { session } = await next.status();
    assert.equal(session?.accountId, spare.id);
    assert.notEqual(spare.id, only.id);
  });

  it('resumes after a daemon restart during the cooldown', async t => {
    await openHeadless(['Usage limit reached. Try again in 5 minutes.']);
    await pass();
    const { next, provider } = await restartDaemon(t);
    h.clock.advance(4 * MIN);
    await next.tick();
    assert.equal(provider.turns.length, 0);
    const waiting = await next.status();
    assert.equal(
      waiting.error,
      'account only is usage limited until 2026-01-01 10:05 UTC'
    );
    h.clock.advance(MIN);
    await next.tick();
    await waitUntil(() => !next.headless.running, { what: 'turn to end' });
    assert.equal(provider.turns.length, 1);
    await next.tick();
    const status = await next.status();
    assert.equal(status.usageLimited, null);
  });
});
