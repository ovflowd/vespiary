import assert from 'node:assert/strict';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { accountHome } from '#providers/accounts.mjs';
import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { createCodexAdapter } from '#providers/codex/index.mjs';
import { reviewedAccount } from '#test/terms.mjs';

import { ADVERSARIAL_PANES } from '../fixtures/adversarial-panes.mjs';
import { createHarness, READY_PANE, settle } from '../fixtures/fakes.mjs';
import { drafts, logins } from '../fixtures/login-panes.mjs';
import { paneFixture as fixture } from '../fixtures/pane-fixture.mjs';
import {
  MIN,
  typedLines,
  claudePane,
  alertsOf,
  postRequest,
  addAccount,
} from './helpers.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { InteractiveSeed } from '#providers/types.d.ts' */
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

  /**
   * Starts the controller and sets the provider's pane before an account change.
   * @param {() => {paneHints: typeof h.provider.paneHints}} adapter - Provider
   * @param {string} pane - Captured input
   */
  const preparePane = async (adapter, pane) => {
    await h.orchestrator.tick();
    h.provider.paneHints = adapter().paneHints;
    h.tmux.state.pane = pane;
  };

  for (const [adapter, name, pane] of drafts) {
    it(`preserves multiline drafts on automatic restart (${name})`, async () => {
      await preparePane(adapter, pane);
      await addAccount(h, 'main');
      await h.orchestrator.tick();
      assert.equal(h.tmux.state.kills, 0);
      assert.equal(h.tmux.sessions.length, 1);
    });
  }

  for (const [adapter, name, pane] of logins) {
    it(`automatically restarts from a complete login screen (${name})`, async () => {
      await preparePane(adapter, pane);
      const account = await addAccount(h, 'main');
      await h.orchestrator.tick();
      assert.equal(h.tmux.sessions.length, 2);
      const status = await h.orchestrator.status();
      assert.equal(status.session?.accountId, account.id);
    });
  }

  for (const [adapter, pane] of /** @type {const} */ ([
    [
      createCodexAdapter,
      '  1. Sign in with ChatGPT\n  2. Provide your own API key\n› 1. Review the build',
    ],
    [
      createClaudeAdapter,
      'Select login method:\n❯ 1. Claude account with subscription\n  2. Anthropic Console account\n❯ my careful draft',
    ],
  ])) {
    it(`avoids automatic restart on quoted login options for ${adapter.name}`, async () => {
      await preparePane(adapter, pane);
      await addAccount(h, 'main');
      await h.orchestrator.tick();
      assert.equal(h.tmux.state.kills, 0);
      assert.equal(h.tmux.sessions.length, 1);
    });
  }

  it('waits on a sign-in screen without nudging, then restarts once an account is usable', async () => {
    await h.orchestrator.tick();
    await postRequest(h);
    await settle();
    h.tmux.state.pane = fixture('claude-login-method');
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
    h.tmux.state.pane = fixture('claude-login-method');
    await h.orchestrator.tick();
    const account = await reviewedAccount(h.services, {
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
    h.tmux.state.pane = fixture('claude-login-method');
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
    const account = await reviewedAccount(h.services, {
      provider: 'claude',
      label: 'login',
      authKind: 'cli_login',
    });
    const initial = accountHome(h.paths.home, account.id);
    await mkdir(initial, { recursive: true });
    await writeFile(join(initial, '.credentials.json'), '{}');
    await h.orchestrator.tick();
    const status = await h.orchestrator.status();
    assert.equal(status.session?.accountId, account.id);
    const login = fixture('claude-login-method');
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
    const own = await reviewedAccount(h.services, {
      provider: 'claude',
      label: 'login',
      authKind: 'cli_login',
    });
    const home = accountHome(h.paths.home, own.id);
    await mkdir(home, { recursive: true });
    await writeFile(join(home, '.credentials.json'), '{}');
    const start = new Date(h.clock.now());
    await utimes(join(home, '.credentials.json'), start, start);
    await h.orchestrator.tick();
    h.tmux.state.pane = READY_PANE;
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
      'The orchestrator is waiting on a Claude Code prompt: "Try the new fullscreen renderer?" (options: Yes, try it / Not now). Vespiary never answers it, and no message or wake reaches the orchestrator until someone does.\nTo do: attach to its session (vespiary orchestrator attach) and answer it, or restart it (vespiary orchestrator restart).'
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

    /**
     * @param {string} kind
     * @returns {VespiaryEvent[]}
     */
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
});
