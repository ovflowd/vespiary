import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { PROVIDER_MOVED } from '../constants.mjs';
import { queueMessage } from '../wake-events.mjs';
import { failNextTurns } from './delivery-helpers.mjs';
import {
  CODEX_READY,
  HOUR,
  MIN,
  claude,
  configure,
  fakes,
  h,
  limit,
  login,
  moves,
  provider,
  recover,
  run,
  running,
  tick,
} from './failover-fixture.mjs';
import { READY_PANE } from './fixtures/fakes.mjs';

/** @import { BuildOptions } from '#providers/types.d.ts' */
/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { Id } from './failover-fixture.mjs' */

/** What Claude Code answers until 3am. */
const NOTICE = "You've hit your weekly limit · resets 3am (UTC)";
const RESET = Date.UTC(2026, 0, 1, 3);
const REFUSED_PANE = `> go on\n  ⎿  ${NOTICE}\n\n> \n`;
const LIMIT_MENU = `> go on
  ⎿  ${NOTICE}

What do you want to do?

❯ 1. Stop and wait for limit to reset
  2. Upgrade your plan

Enter to confirm · Esc to cancel
`;

const LINE = 'one more thing';

/**
 * @param {string} kind - Alert
 * @returns {VespiaryEvent[]}
 */
const alertsOf = kind =>
  h.recorded.filter(({ data }) => data?.kind === `orchestrator.${kind}`);

/**
 * How often everyone was told of a pause, its end and a move.
 *
 * @returns {{ paused: number; restored: number; moved: number; }}
 */
const news = () => ({
  paused: alertsOf('usage_limited').length,
  restored: alertsOf('usage_restored').length,
  moved: alertsOf('moved').length,
});

/**
 * @param {Id} id - Whose headless turns got the line
 * @returns {BuildOptions[]}
 */
const turnsWithLine = id =>
  fakes[id].turns.filter(turn => String(turn.initialPrompt).includes(LINE));

/**
 * How often the line was typed into a terminal.
 *
 * @returns {number}
 */
const typedLine = () =>
  h.tmux.typed.filter(entry => String(entry).includes(LINE)).length;

/**
 * How often Claude Code was started.
 *
 * @returns {number}
 */
const starts = () => fakes.claude.builds.length + fakes.claude.turns.length;

const restartDaemon = async () => {
  await h.orchestrator.stop();
  await h.orchestrator.start();
};

/**
 * Makes the next headless turns of Claude Code fail, one for each error.
 * @param {string[]} errors - What it answers
 */
const failTurns = (...errors) => {
  failNextTurns(fakes.claude, errors);
};

/**
 * Starts on Claude Code, which refuses a queued message until 3am.
 * @param {string} mode - How it runs
 */
const hitLimit = async mode => {
  await configure({ mode });
  await tick();
  await queueMessage(h.orchestrator.runtime, { line: LINE });
  if (mode === 'tmux') {
    h.tmux.state.pane = REFUSED_PANE;
  } else {
    failTurns(NOTICE);
  }
  await tick();
};

for (const mode of ['tmux', 'headless']) {
  describe(`a usage limit in ${mode} mode`, () => {
    beforeEach(() => {
      // Only the manual clock may wake it.
      h.orchestrator.headless.wakeDebounceMs = HOUR;
    });

    it('goes to another account of the provider first, and says nothing', async () => {
      await login('grok');
      await login('claude', { label: 'pins only', weight: 0 });
      const second = await login('claude', { label: 'second', weight: 1 });
      await h.services.accounts.update(second, { enabled: false });
      await configure({ mode });
      await tick();
      await h.services.accounts.update(second, { enabled: true });
      await hitLimit(mode);
      await run(3 * MIN);
      const now = await running();
      assert.equal(now.accountId, second);
      assert.equal(now.from, undefined);
      assert.deepEqual(news(), { paused: 0, restored: 0, moved: 0 });
      const { usageLimited } = await h.orchestrator.status();
      assert.equal(usageLimited, null);
      const heard = mode === 'tmux' ? typedLine() : turnsWithLine('claude');
      assert.equal(
        mode === 'tmux' ? heard : turnsWithLine('claude').length - 1,
        1,
        'the message reaches the new account once'
      );
      assert.equal(fakes.grok.turns.length, 0);
    });

    it('waits for the reset with nowhere to go, and tries again once', async () => {
      await login('grok');
      await login('claude', { label: 'pins only', weight: 0 });
      await configure({ fallbacks: [] });
      await hitLimit(mode);
      const before = fakes.claude.turns.length;
      await run(RESET - h.clock.now() - MIN);
      assert.equal(fakes.claude.turns.length, before);
      assert.deepEqual(h.tmux.typed, []);
      assert.deepEqual(news(), { paused: 1, restored: 0, moved: 0 });

      await run(MIN);
      const status = await h.orchestrator.status();
      assert.equal(status.session?.accountId, claude);
      if (mode === 'tmux') {
        assert.match(String(h.tmux.typed[0]), /usage limit should have reset/);
        assert.equal(h.tmux.sessions.length, 1);
        h.tmux.state.pane = 'working\n* Thinking (esc to interrupt)\n';
        await run(2 * MIN);
        h.tmux.state.pane = READY_PANE;
      } else {
        assert.equal(fakes.claude.turns.length, before + 1);
      }
      await run(3 * MIN);
      assert.deepEqual(news(), { paused: 1, restored: 1, moved: 0 });
      assert.equal(
        mode === 'tmux' ? typedLine() : turnsWithLine('claude').length - 1,
        1,
        'the message waited'
      );
    });

    it('goes to another provider from the last account, and back after the reset', async () => {
      const grok = await login('grok');
      await login('claude', { label: 'pins only', weight: 0 });
      await hitLimit(mode);
      const sessions = h.tmux.sessions.length;
      const refused = fakes.claude.turns.length;
      await tick();
      await run(RESET - h.clock.now() - MIN);
      const moved = await running();
      assert.equal(moved.accountId, grok);
      assert.equal(moved.from, 'claude');
      assert.equal(turnsWithLine('grok').length, 1);
      assert.deepEqual(news(), { paused: 0, restored: 0, moved: 1 });
      assert.equal(h.tmux.sessions.length, sessions, 'nothing starts Claude');
      assert.equal(fakes.claude.turns.length, refused);

      await run(3 * MIN);
      const back = await running();
      assert.equal(back.accountId, claude);
      assert.equal(back.from, undefined);
      assert.deepEqual(news(), { paused: 0, restored: 0, moved: 2 });
      if (mode === 'tmux') {
        assert.equal(fakes.claude.builds.at(-1)?.resume, true);
      } else {
        assert.ok(fakes.claude.turns.at(-1)?.sessionId);
      }
    });

    it('does not take a new account for a limited one after a daemon restart', async () => {
      await configure({ fallbacks: [] });
      await hitLimit(mode);
      await tick();
      await h.orchestrator.stop();
      h.tmux.state.alive = false;
      const second = await login('claude', { label: 'second' });
      await login('grok');
      await configure({ fallbacks: ['grok'] });
      await h.orchestrator.start();
      await tick();
      const now = await running();
      assert.equal(now.accountId, second);
      assert.equal(now.from, undefined);
      assert.equal(fakes.grok.turns.length, 0);
      assert.deepEqual(news(), { paused: 1, restored: 1, moved: 0 });
    });

    it('keeps to the limit of a CLI login through daemon restarts', async () => {
      await h.services.accounts.remove(claude);
      await configure({ fallbacks: [] });
      await hitLimit(mode);
      await tick();
      await restartDaemon();
      await login('grok');
      await configure({ fallbacks: ['grok'] });
      await tick();
      const moved = await running();
      assert.equal(moved.provider, 'grok');
      assert.equal(moved.reason, 'it hit its usage limit');
      await restartDaemon();
      await run(RESET - h.clock.now() - MIN);
      const waiting = await provider();
      assert.equal(waiting, 'grok');
      await run(3 * MIN);
      const back = await provider();
      assert.equal(back, 'claude');
      assert.deepEqual(news(), { paused: 1, restored: 0, moved: 2 });
    });

    it('leaves the CLI login at its limit for an account added meanwhile', async () => {
      await h.services.accounts.remove(claude);
      await configure({ fallbacks: [] });
      await hitLimit(mode);
      await run(3 * MIN);
      const waiting = await running();
      assert.equal(waiting.accountId, null);
      await login('claude', { label: 'pins only', weight: 0 });
      await tick();
      await h.services.accounts.create({
        provider: 'claude',
        label: 'unreviewed',
        authKind: 'api_key',
        secret: 'test',
      });
      await tick();
      const kept = await running();
      assert.equal(kept.accountId, null);
      assert.equal(kept.provider, 'claude');
      const second = await login('claude', { label: 'second' });
      await run(2 * MIN);
      const now = await running();
      assert.equal(now.accountId, second);
      assert.deepEqual(news(), { paused: 1, restored: 1, moved: 0 });
    });

    it('prefers an added account to another provider when the CLI login is at its limit', async () => {
      await h.services.accounts.remove(claude);
      await hitLimit(mode);
      await run(3 * MIN);
      await login('grok');
      const second = await login('claude', { label: 'second' });
      await run(2 * MIN);
      const now = await running();
      assert.equal(now.accountId, second);
      assert.equal(fakes.grok.turns.length, 0);
      assert.deepEqual(news(), { paused: 1, restored: 1, moved: 0 });
    });

    it('comes back on an added account long before the CLI login resets', async () => {
      await login('grok');
      await h.services.accounts.remove(claude);
      await hitLimit(mode);
      await run(10 * MIN);
      const away = await provider();
      assert.equal(away, 'grok');
      const { reset } = h.orchestrator.runtime.route.holds.claude;
      assert.equal(reset, RESET);
      const second = await login('claude', { label: 'second' });
      await run(2 * MIN);
      const now = await running();
      assert.equal(now.accountId, second);
      assert.deepEqual(news(), { paused: 0, restored: 0, moved: 2 });
    });

    it('leaves the CLI login alone until its reset although the fallback runs out', async () => {
      await h.services.accounts.remove(claude);
      const grok = await login('grok');
      await hitLimit(mode);
      await run(5 * MIN);
      const before = starts();
      const again = h.clock.now() + 15 * MIN;
      await h.services.accounts.setCooldown(grok, {
        until: again,
        error: 'usage limit',
      });
      await run(10 * MIN);
      const ended = await h.orchestrator.status();
      assert.equal(ended.session, null);
      assert.equal(ended.state, 'failed');
      assert.equal(
        ended.error,
        'Claude Code is usage limited until 2026-01-01 03:00 UTC'
      );
      const { since, ...limited } = ended.usageLimited ?? {};
      assert.ok(since);
      assert.deepEqual(limited, {
        text: 'account grok is usage limited',
        resetsAt: again,
      });
      const shared = await h.services.kv.get('orchestrator', 'usageLimited');
      assert.equal(shared?.resetsAt, again, 'who writes hears of it');
      assert.deepEqual(moves().slice(1), [
        'The orchestrator stopped on Grok: account grok is usage limited, and no other provider can run. It starts again once one can.',
      ]);

      await restartDaemon();
      await run(10 * MIN);
      const resumed = await h.orchestrator.status();
      assert.equal(resumed.session?.accountId, grok);
      assert.equal(resumed.usageLimited, null);
      await h.services.accounts.setCooldown(grok, {
        until: RESET + HOUR,
        error: 'usage limit',
      });
      await run(RESET - h.clock.now() - MIN);
      assert.equal(starts(), before, 'nothing starts Claude Code');
      await run(3 * MIN);
      const back = await provider();
      assert.equal(back, 'claude');
      assert.deepEqual(news(), { paused: 0, restored: 0, moved: 5 });
    });

    it('leaves an account of a fallback that is now kept for pinned runs', async () => {
      const one = await login('codex', { label: 'one' });
      await configure({ mode });
      await limit(claude);
      await tick();
      const first = await running();
      assert.equal(first.accountId, one);
      h.tmux.state.pane = CODEX_READY;
      const two = await login('codex', { label: 'two' });
      await h.services.accounts.update(one, { weight: 0 });
      await tick();
      const now = await running();
      assert.equal(now.accountId, two);
      assert.equal(moves().length, 1, 'the provider did not change');

      h.tmux.state.pane = CODEX_READY;
      await h.services.accounts.update(two, { weight: 0 });
      await run(3 * MIN);
      const ended = await running();
      assert.equal(ended.provider, undefined);
      assert.match(
        String(moves().at(-1)),
        /stopped on OpenAI Codex: account two is kept for pinned runs/
      );
    });

    it('leaves its own account once that is kept for pinned runs and another provider is free', async () => {
      await configure({ mode });
      await tick();
      await h.services.accounts.update(claude, { weight: 0 });
      await run(3 * MIN);
      const kept = await running();
      assert.equal(kept.accountId, claude, 'nothing else can run');
      const grok = await login('grok');
      await queueMessage(h.orchestrator.runtime, { line: LINE });
      await tick();
      const now = await running();
      assert.equal(now.accountId, grok);
      assert.equal(now.reason, 'every claude account is kept for pinned runs');
      await run(2 * MIN);
      assert.equal(typedLine() + turnsWithLine('claude').length, 0);
      assert.equal(turnsWithLine('grok').length, 1);
      await h.services.accounts.update(claude, { weight: 1 });
      await run(6 * MIN);
      const back = await running();
      assert.equal(back.accountId, claude);
    });

    for (const policy of ['Automatic', 'another pin']) {
      it(`tells that a pause is over when ${policy} replaces the pinned account`, async () => {
        const second = await login('claude', { label: 'second' });
        await configure({
          account: claude,
          accountFailover: false,
          fallbacks: ['grok'],
        });
        await hitLimit(mode);
        await run(3 * MIN);
        assert.deepEqual(news(), { paused: 1, restored: 0, moved: 0 });
        await configure({ account: policy === 'Automatic' ? null : second });
        await run(3 * MIN);
        const now = await running();
        assert.equal(now.accountId, second);
        assert.deepEqual(news(), { paused: 1, restored: 1, moved: 0 });
        assert.deepEqual(h.orchestrator.runtime.route.holds, {});
      });
    }

    it('starts another provider although the last one left a pause', async () => {
      await h.services.accounts.remove(claude);
      await configure({ fallbacks: [] });
      await hitLimit(mode);
      await tick();
      await h.orchestrator.stop();
      h.tmux.state.alive = false;
      await login('grok');
      await configure({ provider: 'codex', fallbacks: ['grok'] });
      await h.orchestrator.start();
      await tick();
      const now = await running();
      assert.equal(now.provider, 'codex');
      assert.equal(now.from, undefined);
    });
  });
}

describe('a usage limit and what follows it', () => {
  it('does not read the old notice of a resumed conversation as a new limit', async () => {
    await login('grok');
    await hitLimit('tmux');
    await run(RESET - h.clock.now());
    const back = await provider();
    assert.equal(back, 'claude');
    h.tmux.state.pane = REFUSED_PANE;
    await tick();
    const kept = await provider();
    assert.equal(kept, 'claude');
    const free = await h.services.accounts.get(claude);
    assert.equal(free.cooldownUntil, RESET);

    // Still there after the start, it is the answer to the new prompt.
    h.clock.advance(MIN);
    await tick();
    const again = await provider();
    assert.equal(again, 'grok');
    const { cooldownUntil } = await h.services.accounts.get(claude);
    assert.equal(cooldownUntil, h.clock.now() + HOUR);
    const { until, count } = h.orchestrator.runtime.route.holds.claude;
    assert.equal(count, 2);
    assert.equal(until, h.clock.now() + 10 * MIN);
    assert.deepEqual(news(), { paused: 0, restored: 0, moved: 3 });
  });

  it('waits longer after each limit of a CLI login, however far its resets are', async () => {
    await h.services.accounts.remove(claude);
    await login('grok');
    await tick();
    for (const count of [1, 2]) {
      h.tmux.state.pane = REFUSED_PANE.replace('3am', `Jan ${count * 4}, 3am`);
      h.clock.advance(MIN);
      await tick();
      const away = await provider();
      assert.equal(away, 'grok');
      const held = h.orchestrator.runtime.route.holds.claude;
      assert.equal(held.count, count);
      h.clock.set(held.reset);
      await tick();
      await tick();
      const back = await provider();
      assert.equal(back, 'claude');
    }
  });

  it('starts on an added account although the CLI login left a pause', async () => {
    await h.services.accounts.remove(claude);
    await configure({ fallbacks: [] });
    await hitLimit('tmux');
    await h.orchestrator.stop();
    h.tmux.state.alive = false;
    const second = await login('claude', { label: 'second' });
    await login('grok');
    await configure({ fallbacks: ['grok'] });
    await h.orchestrator.start();
    await tick();
    const now = await running();
    assert.equal(now.accountId, second);
    assert.deepEqual(news(), { paused: 1, restored: 1, moved: 0 });
  });

  it('leaves the limit menu alone once it moved away', async () => {
    await login('grok');
    await tick();
    h.tmux.state.pane = LIMIT_MENU;
    await tick();
    await run(RESET - h.clock.now() + 3 * MIN);
    const back = await provider();
    assert.equal(back, 'claude');
    assert.equal(h.tmux.sessions.length, 2);
    const reasons = h.recorded
      .filter(({ type }) => type === 'orchestrator.restarted')
      .map(({ data }) => data.reason);
    assert.deepEqual(new Set(reasons), new Set([PROVIDER_MOVED]));
  });

  for (const target of /** @type {const} */ (['claude', 'grok'])) {
    it(`tells of a pause a draft causes, and of its end on ${target}`, async () => {
      await tick();
      const next = await login(target, { label: 'next' });
      h.tmux.state.pane = REFUSED_PANE.replace('> \n', '> my draft\n');
      await tick();
      await run(3 * MIN);
      const kept = await running();
      assert.equal(kept.accountId, claude);
      assert.deepEqual(news(), { paused: 1, restored: 0, moved: 0 });
      h.tmux.state.pane = REFUSED_PANE;
      await tick();
      await tick();
      const now = await running();
      assert.equal(now.accountId, next);
      const same = target === 'claude';
      assert.deepEqual(news(), {
        paused: 1,
        restored: Number(same),
        moved: Number(!same),
      });
    });
  }

  it('notes that a message was answered before another account takes over', async () => {
    const { sendKeys, state } = h.tmux;
    await tick();
    const second = await login('claude', { label: 'second' });
    let answered = '';
    h.tmux.sendKeys = async (...keys) => {
      await sendKeys(...keys);
      answered = state.pane;
      state.pane = 'working\n✻ Thinking… (esc to interrupt)\n\n> \n';
    };
    await queueMessage(h.orchestrator.runtime, { line: LINE });
    await tick();
    assert.equal(typedLine(), 1);
    await h.services.accounts.update(claude, { weight: 0 });
    await tick();
    state.pane = answered;
    for (let pass = 0; pass < 4; pass++) {
      await tick();
    }
    const now = await running();
    assert.equal(now.accountId, second);
    assert.equal(typedLine(), 1, 'the new session does not get it again');
  });

  it('keeps a CLI login that works when an account is added that cannot run', async () => {
    await h.services.accounts.remove(claude);
    await login('grok');
    await tick();
    await login('claude', { label: 'pins only', weight: 0 });
    await queueMessage(h.orchestrator.runtime, { line: LINE });
    await run(3 * MIN);
    const now = await running();
    assert.deepEqual(now, {
      provider: 'claude',
      accountId: null,
      mode: 'tmux',
      from: undefined,
      reason: undefined,
      error: null,
      state: 'idle',
    });
    assert.equal(h.tmux.sessions.length, 1);
    assert.equal(typedLine(), 1);
  });

  it('goes on after the reset on the account it had before a daemon restart', async () => {
    await configure({ fallbacks: [] });
    await hitLimit('tmux');
    await tick();
    await restartDaemon();
    await tick();
    const adopted = await h.orchestrator.status();
    assert.equal(adopted.session?.accountId, claude);
    assert.ok(adopted.usageLimited);
    await h.services.accounts.update(claude, { weight: 0 });
    await run(RESET - h.clock.now());
    assert.match(String(h.tmux.typed[0]), /usage limit should have reset/);
    assert.equal(h.tmux.sessions.length, 1);
  });

  it('says why a restart cannot start again', async () => {
    await h.services.accounts.remove(claude);
    await tick();
    await login('claude', { label: 'pins only', weight: 0 });
    const reason = 'every claude account is kept for pinned runs';
    await assert.rejects(
      h.orchestrator.restart({ by: 'admin' }),
      new RegExp(`Claude Code cannot start: ${reason}`, 'u')
    );
    assert.equal(h.tmux.state.kills, 0, 'the terminal goes on');
    h.tmux.state.pane = LIMIT_MENU;
    await tick();
    await run(RESET - h.clock.now() + 3 * MIN);
    const now = await running();
    assert.equal(now.provider, undefined);
    assert.equal(now.state, 'failed');
    assert.equal(now.error, reason);
    const second = await login('claude', { label: 'second' });
    await tick();
    const started = await running();
    assert.equal(started.accountId, second);
  });

  it('tells only of the move when a start by hand ends the pause', async () => {
    const { orchestrator } = h;
    await configure({ fallbacks: [] });
    await hitLimit('tmux');
    await orchestrator.stopSession({ by: 'admin' });
    const grok = await login('grok');
    await configure({ fallbacks: ['grok'] });
    await orchestrator.startSession({ by: 'admin' });
    await tick();
    const now = await running();
    assert.equal(now.accountId, grok);
    assert.deepEqual(news(), { paused: 1, restored: 0, moved: 1 });
    const { usageLimited } = await orchestrator.status();
    assert.equal(usageLimited, null);
  });

  it('tries the other account of a fallback before the next provider', async () => {
    const grok = await login('grok');
    const one = await login('codex', { label: 'one' });
    const two = await login('codex', { label: 'two' });
    await limit(claude);
    await limit(grok);
    await tick();
    const first = await running();
    h.tmux.state.pane = CODEX_READY;
    await recover(grok);
    await limit(String(first.accountId));
    await tick();
    const second = await running();
    assert.deepEqual(
      [first.accountId, second.accountId].toSorted(),
      [one, two].toSorted()
    );
    assert.equal(moves().length, 1, 'the provider did not change');
  });

  it('does not take repeated limits for a failing CLI', async () => {
    const short = 'Usage limit reached. Try again in 5 minutes.';
    await h.services.accounts.remove(claude);
    h.orchestrator.headless.wakeDebounceMs = HOUR;
    failTurns(short, short);
    await configure({ mode: 'headless' });
    await tick();
    await run(5 * MIN);
    assert.equal(fakes.claude.turns.length, 2);
    await tick();
    h.clock.advance(5 * MIN);
    await login('grok');
    await tick();
    assert.equal(fakes.claude.turns.length, 3);
    const now = await provider();
    assert.equal(now, 'claude');
  });

  it('starts again on a replaced credential instead of moving away', async () => {
    await configure({ fallbacks: [] });
    await hitLimit('tmux');
    await login('grok');
    await configure({ fallbacks: ['grok'] });
    await h.services.accounts.update(claude, { secret: 'another key' });
    await tick();
    const now = await running();
    assert.equal(now.accountId, claude);
    assert.equal(h.tmux.sessions.length, 2);
    assert.deepEqual(news(), { paused: 1, restored: 1, moved: 0 });
  });
});
