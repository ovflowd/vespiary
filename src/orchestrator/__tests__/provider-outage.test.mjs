import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { createCodexAdapter } from '#providers/codex/index.mjs';
import { createGrokAdapter } from '#providers/grok/index.mjs';

import { queueMessage } from '../wake-events.mjs';
import {
  CODEX_READY,
  HOUR,
  MIN,
  OUTAGE,
  ask,
  claude,
  configure,
  fake,
  fakes,
  h,
  limit,
  login,
  moveAlerts,
  moves,
  provider,
  recover,
  run,
  running,
  tick,
} from './failover-fixture.mjs';
import { DIALOG_PANE, DRAFT_PANE, READY_PANE } from './fixtures/fakes.mjs';
import { paneFixture } from './fixtures/pane-fixture.mjs';

describe('a provider outage', () => {
  it('moves to Grok once the prompt is empty, and back when Claude Code works and Grok is idle', async () => {
    const grok = await login('grok');
    await tick();
    await limit(claude);
    h.tmux.state.pane = DRAFT_PANE;
    await tick();
    const waiting = await running();
    assert.equal(waiting.provider, 'claude');
    assert.equal(
      waiting.error,
      'Account change is waiting: draft in prompt',
      'a draft exists only in the prompt'
    );

    h.tmux.state.pane = READY_PANE;
    await tick();
    const moved = await running();
    assert.deepEqual(moved, {
      provider: 'grok',
      accountId: grok,
      // Grok's prompt cannot be read, so a terminal could not be woken.
      mode: 'headless',
      from: 'claude',
      reason: 'account claude is usage limited',
      error: null,
      state: 'idle',
    });
    assert.equal(h.tmux.state.alive, false);
    const [turn] = fakes.grok.turns.slice(-1);
    assert.equal(turn?.model, null, 'the model and effort are Claude Code’s');
    assert.equal(turn?.effort, undefined);
    assert.match(
      String(turn?.initialPrompt),
      /because Vespiary moved it to another provider\./
    );
    const status = await h.orchestrator.status();
    assert.equal(status.modelChange, undefined, 'nothing waits for a restart');
    assert.equal(status.modeChange, undefined);

    await recover(claude);
    h.clock.advance(4 * MIN);
    await tick();
    const early = await provider();
    assert.equal(early, 'grok', 'it stays for five minutes');

    h.clock.advance(MIN);
    await queueMessage(h.orchestrator.runtime, { line: 'one more thing' });
    await tick();
    const back = await running();
    assert.equal(back.provider, 'claude');
    assert.equal(back.accountId, claude);
    assert.equal(back.from, undefined);
    assert.equal(fakes.claude.builds.at(-1)?.model, 'opus');
    assert.equal(fakes.claude.builds.at(-1)?.resume, true);
    assert.deepEqual(moves(), [
      'The orchestrator moved from Claude Code to Grok: account claude is usage limited. It works without the confirmation gate there.',
      'The orchestrator is back on Claude Code.',
    ]);
    await tick();
    await tick();
    assert.deepEqual(
      h.tmux.typed.filter(line => String(line).includes('one more thing')),
      ['one more thing'],
      'a message that waited reaches it once'
    );
  });

  it('starts on a fallback when the configured provider cannot run at all', async () => {
    const codex = await login('codex');
    await limit(claude);
    await tick();
    const now = await running();
    assert.equal(now.provider, 'codex');
    assert.equal(now.accountId, codex);
    assert.equal(now.mode, 'tmux', 'its prompt can be read');
  });

  it('waits for the reset the CLI names when it runs on its own login', async () => {
    await h.services.accounts.remove(claude);
    await login('grok');
    await tick();
    const reset = new Date(h.clock.now() + 3 * HOUR);
    const at = `${reset.getUTCHours()}:${String(reset.getUTCMinutes()).padStart(2, '0')}`;
    h.tmux.state.pane = `> go on\n  ⎿  You've hit your weekly limit · resets at ${at} (UTC)\n\n> \n`;
    await tick();
    await tick();
    const moved = await running();
    assert.equal(moved.provider, 'grok');
    assert.equal(moved.reason, 'it hit its usage limit');
    h.clock.advance(2 * HOUR);
    await tick();
    const early = await provider();
    assert.equal(early, 'grok');
    h.clock.advance(HOUR);
    await tick();
    const back = await provider();
    assert.equal(back, 'claude');
  });

  it('moves on when the fallback hits its limit too', async () => {
    const grok = await login('grok');
    const codex = await login('codex');
    await tick();
    await limit(claude);
    await tick();
    await limit(grok);
    await tick();
    const now = await running();
    assert.equal(now.accountId, codex);
    assert.equal(now.reason, 'account grok is usage limited');
  });

  it('uses the other accounts of the provider first', async () => {
    await login('grok');
    const second = await login('claude', { label: 'second' });
    await tick();
    await limit(claude);
    await tick();
    const now = await running();
    assert.equal(now.accountId, second);
    assert.equal(now.from, undefined);
  });

  it('keeps a conversation that works through a short error of another run', async () => {
    await login('grok');
    await tick();
    await h.services.accounts.setError(claude, 'rate limited: 429');
    await tick();
    const now = await provider();
    assert.equal(now, 'claude');
  });

  it('moves away from a sign-in screen', async () => {
    fakes.claude.paneHints = {
      ...fakes.claude.paneHints,
      login: [/^\s*Select login method:/m],
    };
    await login('grok');
    await tick();
    h.tmux.state.pane = paneFixture('claude-login-method');
    await tick();
    await tick();
    const now = await provider();
    assert.equal(now, 'grok');
  });

  it('stays while a draft may only read like the sign-in screen', async () => {
    await login('grok');
    await tick();
    h.tmux.state.pane =
      'Select login method:\n❯ 1. Claude account with subscription';
    await tick();
    await tick();
    const now = await running();
    assert.equal(now.provider, 'claude');
    assert.equal(now.error, null);
  });

  it('waits less and less eagerly for a CLI that keeps failing', async () => {
    await login('codex');
    const { clock, tmux } = h;
    /**
     * Claude Code exits right after each start, until Codex takes over.
     *
     * @returns {Promise<number>}
     */
    const fail = async () => {
      for (let pass = 0; pass < 9; pass++) {
        const id = await provider();
        if (id === 'codex') {
          return pass;
        }
        tmux.state.dead = true;
        await tick();
        clock.advance(30_000);
      }
      return assert.fail('no fallback took over');
    };
    await tick();
    tmux.state.dead = true;
    await tick();
    const retried = await provider();
    assert.notEqual(retried, 'codex', 'one failure is retried');
    await fail();
    const { reason } = await running();
    assert.equal(reason, 'it keeps failing');

    for (const wait of [5, 10, 20]) {
      tmux.state.pane = CODEX_READY;
      await tick();
      clock.advance((wait - 1) * MIN);
      await tick();
      const held = await provider();
      assert.equal(held, 'codex', `it is not tried before ${wait} minutes`);
      clock.advance(6 * MIN);
      await tick();
      await tick();
      const again = await provider();
      assert.equal(again, 'claude');
      await fail();
    }
  });

  it('keeps the session when no fallback can start', async () => {
    fakes.codex.buildInteractive = () => {
      throw new Error('missing CLI configuration');
    };
    fakes.codex.buildHeadlessTurn = undefined;
    await login('codex');
    await tick();
    await limit(claude);
    await tick();
    assert.equal(h.tmux.state.kills, 0);
    const now = await running();
    assert.equal(now.provider, 'claude');
  });

  it('runs a fallback in turns when its login works only for those', async () => {
    fakes.codex.buildInteractive = () => {
      throw new TypeError('an API key works only for codex exec');
    };
    const codex = await login('codex');
    await tick();
    await limit(claude);
    await tick();
    const now = await running();
    assert.equal(now.accountId, codex);
    assert.equal(now.mode, 'headless');
  });

  it('moves a headless orchestrator, and keeps a saved change for its return', async () => {
    const grok = await login('grok');
    await configure({ mode: 'headless' });
    await tick();
    await limit(claude);
    await configure({ model: 'sonnet' });
    await tick();
    const now = await running();
    assert.equal(now.accountId, grok);
    await recover(claude);
    h.clock.advance(6 * MIN);
    await tick();
    const back = await provider();
    assert.equal(back, 'claude');
    assert.equal(fakes.claude.turns.at(-1)?.model, 'sonnet');
  });

  it('stays after one failed turn, and moves after the second', async () => {
    fakes.claude = fake('claude', createClaudeAdapter(), OUTAGE);
    await login('grok');
    await configure({ mode: 'headless' });
    await ask();
    await tick();
    assert.equal(fakes.claude.turns.length, 1);
    await run(14 * MIN);
    const waiting = await running();
    assert.equal(waiting.provider, 'claude', 'one error passes by itself');
    assert.equal(fakes.claude.turns.length, 1, 'its account cools down');

    await run(10 * MIN);
    assert.equal(fakes.claude.turns.length, 2);
    const now = await running();
    assert.equal(now.provider, 'grok');
    assert.equal(now.reason, 'it keeps failing');
  });

  it('judges a session by its own account, not by one that is worse off', async () => {
    await login('grok');
    await tick();
    const second = await login('claude', { label: 'a second' });
    await limit(second);
    await h.services.accounts.setError(claude, 'rate limited: 429');
    await tick();
    const now = await running();
    assert.equal(now.accountId, claude);
    assert.equal(h.tmux.state.kills, 0);
  });

  it('swaps less and less often with a CLI that keeps failing in turns', async () => {
    fakes.claude = fake('claude', createClaudeAdapter(), OUTAGE);
    await login('grok');
    await configure({ mode: 'headless' });
    await run(8 * HOUR);
    const returns = moveAlerts().filter(
      ({ data }) => data.severity === 'success'
    );
    const waits = returns.map(({ at }, index) =>
      index ? at - returns[index - 1].at : 0
    );
    assert.deepEqual(
      waits.slice(1),
      waits.slice(1).toSorted((a, b) => a - b)
    );
    assert.ok(moves().length <= 12, `${moves().length} moves`);
  });

  it('swaps less and less often between two fallbacks that both fail', async () => {
    fakes.grok = fake('grok', createGrokAdapter(), OUTAGE);
    fakes.codex = fake('codex', createCodexAdapter(), OUTAGE);
    fakes.codex.buildInteractive = () => {
      throw new TypeError('an API key works only for codex exec');
    };
    await login('grok');
    await login('codex');
    await limit(claude);
    await run(8 * HOUR);
    const early = moveAlerts().filter(
      ({ at }) => at < h.clock.now() - 4 * HOUR
    );
    assert.ok(moves().length <= 20, `${moves().length} moves`);
    assert.ok(moves().length - early.length <= 4, `${early.length} early`);
  });

  it('comes back less and less often to a limit that names no reset', async () => {
    await login('grok');
    await run(12 * HOUR, async () => {
      const id = await provider();
      if (id === 'claude') {
        h.tmux.state.pane =
          "> go on\n  ⎿  You've hit your monthly limit\n\n> \n";
      }
    });
    assert.ok(moves().length <= 14, `${moves().length} moves`);
    const now = await provider();
    assert.equal(now, 'grok');
  });

  it('comes back at each reset of a limit it works up to', async () => {
    await login('grok');
    await tick();
    for (let round = 0; round < 8; round++) {
      await h.services.accounts.setCooldown(claude, {
        until: h.clock.now() + 30 * MIN,
        error: 'usage limit',
      });
      await tick();
      const away = await provider();
      assert.equal(away, 'grok');
      await run(31 * MIN);
      const back = await provider();
      assert.equal(back, 'claude', `round ${round}`);
      h.clock.advance(2 * HOUR);
      await tick();
    }
  });

  it('goes back although a request stays open', async () => {
    await login('grok');
    await ask();
    await tick();
    await limit(claude);
    await run(2 * HOUR);
    const away = await provider();
    assert.equal(away, 'grok');
    await recover(claude);
    await run(15 * MIN);
    const back = await provider();
    assert.equal(back, 'claude');
    assert.match(
      String(fakes.claude.builds.at(-1)?.initialPrompt),
      /Open requests \(1\)/,
      'it is told about the request'
    );
  });

  it('keeps giving work to a fallback through short errors of other runs', async () => {
    const codex = await login('codex');
    await tick();
    await limit(claude);
    await tick();
    h.tmux.state.pane = CODEX_READY;
    await ask();
    await run(30 * MIN, async () => {
      await h.services.accounts.setError(codex, 'rate limited: 429');
      await h.services.board.set(
        'Working',
        { by: 'token:orchestrator' },
        { section: 'main' }
      );
    });
    const now = await running();
    assert.equal(now.accountId, codex);
    assert.equal(h.tmux.sessions.length, 2, 'the same session all along');
    assert.ok(h.countOf('orchestrator.nudged') > 0, 'the request reached it');
  });

  it('ends a fallback at its limit when nothing else can run, and starts again with the first that can', async () => {
    const grok = await login('grok');
    await tick();
    await limit(claude);
    await tick();
    await ask();
    await h.services.accounts.setCooldown(grok, {
      until: h.clock.now() + 2 * HOUR,
      error: 'usage limit',
    });
    await run(HOUR);
    const ended = await running();
    assert.equal(ended.state, 'failed');
    assert.equal(
      ended.error,
      'account claude is usage limited until 2026-01-02 00:00 UTC'
    );
    assert.deepEqual(moves().slice(1), [
      'The orchestrator stopped on Grok: account grok is usage limited, and no other provider can run. It starts again once one can.',
    ]);
    await run(HOUR + 5 * MIN);
    const now = await running();
    assert.equal(now.accountId, grok);
    assert.equal(moves().length, 3);
  });

  it('names the first reset of all its providers that can run, not only of its own and the last one', async () => {
    const grok = await login('grok');
    const codex = await login('codex');
    // It resets first, but only pinned runs may use it.
    const spare = await login('grok', { label: 'spare', weight: 0 });
    await tick();
    const start = h.clock.now();
    /**
     * @param {string} id
     * @param {number} hours
     * @returns {Promise<void>}
     */
    const limitFor = (id, hours) =>
      h.services.accounts.setCooldown(id, {
        until: start + hours * HOUR,
        error: 'usage limit',
      });
    await limitFor(spare, 1);
    await limitFor(claude, 24);
    await tick();
    await limitFor(grok, 2);
    await tick();
    const last = await provider();
    assert.equal(last, 'codex');
    h.tmux.state.pane = CODEX_READY;
    await limitFor(codex, 24);
    await tick();
    await tick();
    const { usageLimited } = await h.orchestrator.status();
    assert.equal(usageLimited?.resetsAt, start + 2 * HOUR);
    h.clock.advance(2 * HOUR);
    await tick();
    const now = await running();
    assert.equal(now.accountId, grok);
  });

  it('names no reset of a provider whose CLI cannot start', async () => {
    const grok = await login('grok');
    const codex = await login('codex');
    await tick();
    const start = h.clock.now();
    await limit(claude);
    await tick();
    await h.services.accounts.setCooldown(grok, {
      until: start + HOUR,
      error: 'usage limit',
    });
    await tick();
    fakes.grok.buildHeadlessTurn = undefined;
    h.tmux.state.pane = CODEX_READY;
    await limit(codex);
    await tick();
    await tick();
    const { usageLimited } = await h.orchestrator.status();
    assert.equal(usageLimited?.resetsAt, start + 24 * HOUR);
  });

  it('starts nothing on a fallback without access, and says why', async () => {
    const codex = await login('codex');
    await tick();
    await limit(claude);
    await tick();
    await h.services.accounts.update(codex, { enabled: false });
    await assert.rejects(
      h.orchestrator.tmuxDriver.launch({ reason: 'a test', resume: true }),
      /the fallback cannot start: account codex is disabled/
    );
  });

  it('still reports a dialog that holds the move', async () => {
    await login('grok');
    await tick();
    h.tmux.state.pane = DIALOG_PANE;
    await limit(claude);
    await tick();
    h.clock.advance(HOUR);
    await tick();
    const status = await h.orchestrator.status();
    assert.equal(status.session?.provider, 'claude');
    assert.equal(status.dialog, true);
    assert.equal(
      status.error,
      'Account change is waiting: dialog or selection open'
    );
    assert.ok(
      h.recorded.some(({ data }) => data?.kind === 'orchestrator.dialog'),
      'the owner is asked to answer it'
    );
  });
});
