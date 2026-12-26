import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { reviewedAccount } from '#test/terms.mjs';
import { waitUntil } from '#test/wait.mjs';

import {
  createFakeProvider,
  createHarness,
  DIALOG_PANE,
  READY_PANE,
} from '../fixtures/fakes.mjs';
import { MIN, postRequest, addAccount, idle } from './helpers.mjs';

/** @import { Account } from '#services/models.d.ts' */
/** @import { Harness } from './helpers.mjs' */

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

  /**
   * Starts a tmux session on a soft pin with a fallback account.
   *
   * @returns {Promise<{ pin: Account; other: Account; }>}
   */
  const openSoftPin = async () => {
    await open({}, 'tmux');
    const pin = await addAccount(h, 'primary');
    const other = await addAccount(h, 'other');
    await h.services.settings.update('orchestrator', {
      account: pin.id,
      accountFailover: true,
    });
    await h.orchestrator.tick();
    return { pin, other };
  };

  it('keeps a headless session on the account it was made with, and starts afresh when that account goes', async () => {
    await open();
    const first = await addAccount(h, 'a');
    await h.orchestrator.tick();
    await idle(h);
    const second = await addAccount(h, 'b');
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

  it('holds a disabled pin and waits while every account cools down', async () => {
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
    await h.orchestrator.tick();
    assert.equal(h.provider.builds.length, 0);
    await h.services.accounts.setError(older.id, null);
    await h.orchestrator.tick();
    assert.equal(h.provider.builds[0]?.account?.id, older.id);
  });

  for (const provider of /** @type {const} */ (['claude', 'codex'])) {
    it(`applies a strict ${provider} pin only on restart`, async () => {
      await open({}, 'tmux');
      const first = await addAccount(h, 'first');
      await h.services.settings.update('orchestrator', { account: first.id });
      await h.orchestrator.tick();
      const next = await reviewedAccount(h.services, {
        provider,
        label: 'next',
        authKind: 'api_key',
        secret: 'test',
      });
      await h.services.settings.update('orchestrator', {
        provider,
        account: next.id,
      });
      await h.orchestrator.tick();
      const running = await h.orchestrator.status();
      assert.equal(running.session?.accountId, first.id);
      assert.equal(running.error, null);
      h.provider.id = provider;
      const restarted = await h.orchestrator.restart({ by: 'admin' });
      assert.equal(restarted.session?.accountId, next.id);
      assert.equal(restarted.session?.provider, provider);
    });
  }

  it('keeps its session through a limit no other account can take over', async () => {
    await open({}, 'tmux');
    const only = await addAccount(h, 'only');
    await h.orchestrator.tick();
    await h.services.accounts.setCooldown(only.id, {
      until: h.clock.now() + 60 * MIN,
      error: 'usage limit',
    });
    await h.orchestrator.tick();
    const status = await h.orchestrator.status();
    assert.equal(status.session?.accountId, only.id);
    assert.equal(h.tmux.sessions.length, 1);
  });

  for (const [kind, pane, blocker] of [
    ['a draft', '> my draft\n  second line', 'draft in prompt'],
    ['a collapsed paste', '> [Pasted text #1 +5 lines]', 'draft in prompt'],
    ['a dialog', DIALOG_PANE, 'dialog or selection open'],
    ['an unreadable prompt', 'redrawing', 'no readable prompt'],
  ]) {
    it(`keeps ${kind} until the prompt is empty before changing accounts`, async () => {
      const { pin, other } = await openSoftPin();
      h.tmux.state.pane = String(pane);
      await h.services.accounts.setCooldown(pin.id, {
        until: h.clock.now() + 60 * MIN,
        error: 'usage limit',
      });
      await h.orchestrator.tick();
      const waiting = await h.orchestrator.status();
      assert.equal(waiting.session?.accountId, pin.id);
      assert.equal(waiting.error, `Account change is waiting: ${blocker}`);
      assert.equal(h.tmux.state.pane, pane);
      assert.deepEqual(h.tmux.typed, []);
      // A strict pin that stops working ends its session the same way.
      await h.services.settings.update('orchestrator', {
        accountFailover: false,
      });
      await h.services.accounts.update(pin.id, { enabled: false });
      await h.orchestrator.tick();
      assert.equal(h.tmux.state.kills, 0);
      await h.services.settings.update('orchestrator', {
        accountFailover: true,
      });

      h.tmux.state.pane = READY_PANE;
      await h.orchestrator.tick();
      const moved = await h.orchestrator.status();
      assert.equal(moved.session?.accountId, other.id);
      assert.equal(moved.error, null);
    });
  }

  it('leaves a sign-in screen for another account, and forgets a change that is no longer due', async () => {
    await open({}, 'tmux');
    const first = await addAccount(h, 'first');
    await h.orchestrator.tick();
    const other = await addAccount(h, 'other');
    h.tmux.state.pane = '> my draft';
    await h.services.accounts.update(first.id, { enabled: false });
    await h.orchestrator.tick();
    await h.services.accounts.update(first.id, { enabled: true });
    await h.orchestrator.tick();
    const kept = await h.orchestrator.status();
    assert.equal(kept.session?.accountId, first.id);
    assert.equal(kept.error, null);

    h.tmux.state.pane =
      'Select login method:\n❯ 1. Claude account with subscription\n  2. Anthropic Console account\n';
    await h.services.accounts.update(first.id, { enabled: false });
    await h.orchestrator.tick();
    const moved = await h.orchestrator.status();
    assert.equal(moved.session?.accountId, other.id);
  });

  it('moves a running orchestrator off a disabled soft pin and reports a strict hold', async () => {
    const { pin, other } = await openSoftPin();
    await h.services.accounts.update(pin.id, { enabled: false });
    await h.orchestrator.tick();
    const moved = await h.orchestrator.status();
    assert.equal(moved.session?.accountId, other.id);
    await h.services.settings.update('orchestrator', {
      accountFailover: false,
    });
    await h.orchestrator.tick();
    const held = await h.orchestrator.status();
    assert.match(String(held.error), /account primary is disabled/);
    assert.equal(held.session, null);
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
});
