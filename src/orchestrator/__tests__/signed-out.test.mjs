import assert from 'node:assert/strict';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { accountHome } from '#providers/accounts.mjs';
import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { createCodexAdapter } from '#providers/codex/index.mjs';
import { reviewedAccount } from '#test/terms.mjs';
import { waitUntil } from '#test/wait.mjs';

import { blocksTyping, classifyPane } from '../pane-input.mjs';
import { claudeScreen, EARLIER, message } from './fixtures/claude-screen.mjs';
import {
  createFakeProvider,
  createHarness,
  settle,
} from './fixtures/fakes.mjs';
import { paneFixture } from './fixtures/pane-fixture.mjs';

/** @import { SetupScreen } from '#providers/types.d.ts' */
/** @import { Account } from '#services/types.d.ts' */

const MIN = 60_000;
const CLAUDE = createClaudeAdapter().paneHints;
const CODEX = createCodexAdapter().paneHints;

const EXPIRED = paneFixture('claude-login-expired');
const FOOTER = '  ⚠ Not logged in · run /login';
const NOTICE = '∷ Login expired · Please run /login';
const IDLE = claudeScreen(EARLIER);
const CODEX_ERROR =
  '■ Your access token could not be refreshed because your refresh token was\nalready used. Please log out and sign in again.';

/**
 * @param {string} text
 * @returns {SetupScreen | null}
 */
const screenOf = (text, hints = CLAUDE) => classifyPane(text, hints).screen;

/**
 * @param {string} rows
 * @returns {string}
 */
const codex = rows => `${rows}\n\n›\n\n  ? for shortcuts\n`;

describe('a CLI signed out beside its live prompt', () => {
  it('reads the recorded screen, and types nothing there', () => {
    const view = classifyPane(EXPIRED, CLAUDE);
    assert.equal(view.ready, true);
    assert.equal(view.screen, 'login');
    assert.equal(blocksTyping(view), true);
  });

  it('reads the footer or the notice alone', () => {
    assert.equal(screenOf(claudeScreen(EARLIER, { footer: FOOTER })), 'login');
    for (const notice of [
      NOTICE,
      '  ⎿  Not logged in · Please run /login',
      '  ⎿  Invalid API key · Please run /login',
    ]) {
      const turn = [...EARLIER, '', ...message('go on'), notice];
      assert.equal(screenOf(claudeScreen(turn)), 'login', notice);
      const done = [...turn, '', '✻ Simmered for 1s · done 15:20'];
      assert.equal(screenOf(claudeScreen(done)), 'login', notice);
    }
  });

  for (const [name, text] of /** @type {const} */ ([
    ['a reply', claudeScreen([...EARLIER, '', `● ${NOTICE}`, `  ${FOOTER}`])],
    [
      'a whole reply with the exact words',
      claudeScreen(['❯ go on', '', '● Login expired · Please run /login']),
    ],
    [
      'tool output',
      claudeScreen([
        '❯ go on',
        '',
        '● Bash(claude -p hi)',
        '  ⎿  Not logged in · Please run /login',
      ]),
    ],
    [
      'the screen quoted by a tool',
      claudeScreen([
        '❯ go on',
        '● Bash(cat capture.txt)',
        ...EXPIRED.split('\n').map(row => `     ${row}`),
      ]),
    ],
    ['a draft', claudeScreen(EARLIER, { input: `${NOTICE}\n${FOOTER}` })],
    ['a message', claudeScreen([...message(`${NOTICE}\n${FOOTER}`), '● Ok.'])],
    [
      'a notice above a newer turn',
      claudeScreen([
        '❯ go on',
        NOTICE,
        '',
        '❯ /login',
        '  ⎿  Login successful',
      ]),
    ],
  ])) {
    it(`ignores the words in ${name}`, () => {
      const view = classifyPane(text, CLAUDE);
      assert.equal(view.ready, true);
      assert.equal(view.screen, null);
    });
  }

  it("reads Codex's refused refresh only as its own newest error", () => {
    assert.equal(screenOf(codex(CODEX_ERROR), CODEX), 'login');
    assert.equal(screenOf(codex(`• It says:\n  ${CODEX_ERROR}`), CODEX), null);
    assert.equal(screenOf(codex(`${CODEX_ERROR}\n\n• Done`), CODEX), null);
  });
});

describe('an orchestrator whose login expired', () => {
  /** @type {Awaited<ReturnType<typeof createHarness>>} */
  let h;
  /** @type {Account} */
  let own;

  /** @param {string} id - Account whose CLI login is written now */
  const signIn = async id => {
    const home = accountHome(h.paths.home, id);
    await mkdir(home, { recursive: true });
    const file = join(home, '.credentials.json');
    await writeFile(file, '{"claudeAiOauth":{}}');
    const at = new Date(h.clock.now());
    await utimes(file, at, at);
  };

  /**
   * @param {string} label
   * @returns {Promise<Account>}
   */
  const addLogin = async label => {
    const account = await reviewedAccount(h.services, {
      provider: 'claude',
      label,
      authKind: 'cli_login',
    });
    await signIn(account.id);
    return account;
  };

  const addKey = () =>
    reviewedAccount(h.services, {
      provider: 'claude',
      label: 'key',
      authKind: 'api_key',
      secret: 'old',
    });

  /** @param {string} id - Account the dashboard signs in, then tests */
  const signInOutside = async id => {
    await signIn(id);
    const off = h.services.accounts.registerTester('claude', async () => ({
      ok: true,
    }));
    await h.services.accounts.test(id);
    off();
    await settle();
  };

  const ticks = async (count = 1) => {
    for (let pass = 0; pass < count; pass += 1) {
      h.clock.advance(10_000);
      await h.orchestrator.tick();
    }
  };

  const alerts = () =>
    h.recorded.filter(
      event =>
        event.type === 'alert' && event.data.kind === 'orchestrator.needs_login'
    );

  beforeEach(async () => {
    const provider = createFakeProvider();
    provider.paneHints = CLAUDE;
    provider.loginFiles = ['.credentials.json'];
    const grok = createFakeProvider();
    grok.id = 'grok';
    h = await createHarness({ provider, alternatives: { grok } });
    own = await addLogin('work');
    await h.services.settings.update('orchestrator', {
      account: own.id,
      accountFailover: false,
    });
    h.clock.advance(MIN);
    await h.orchestrator.start();
    await h.orchestrator.tick();
    h.tmux.state.pane = IDLE;
    await ticks();
  });

  afterEach(() => h.close());

  it('signs the account out, says so once, keeps the work and types nothing', async () => {
    const approval = await h.services.approvals.create({
      kind: 'merge',
      summary: 'Land it',
      requestedBy: 'token:orchestrator',
    });
    h.tmux.state.pane = EXPIRED;
    await h.services.approvals.decide(approval.ref, {
      approve: true,
      by: 'owner',
      via: 'socket',
      roles: ['owner'],
    });
    await h.services.requests.post({
      text: 'Status?',
      source: 'mcp',
      fromLabel: 'worker',
    });
    await settle();
    await ticks(2);
    const status = await h.orchestrator.status();
    assert.equal(status.state, 'needs_login');
    assert.equal(status.error, 'account work is signed out');
    const state = h.recorded.findLast(
      event => event.type === 'orchestrator.state'
    );
    assert.equal(state?.data.reason, 'account work is signed out');

    await ticks(30);
    assert.deepEqual(h.tmux.typed, []);
    assert.equal(h.tmux.sessions.length, 1);
    const [alert, ...more] = alerts();
    assert.equal(more.length, 0);
    assert.match(String(alert?.data.text), /account "work" is signed out/);
    assert.ok(
      String(alert?.data.text).includes(`vespiary accounts login ${own.id}`)
    );
    const refused = await h.services.accounts.get(own.id);
    assert.equal(refused.lastErrorClass, 'auth');
    const pending = await h.orchestrator.runtime.gatherPending();
    assert.equal(pending.requests.length, 1);
    assert.equal(pending.approvals.length, 1);
  });

  it('starts a fresh session by itself after the owner signs in', async () => {
    h.tmux.state.pane = EXPIRED;
    await ticks(40);
    assert.equal(h.tmux.sessions.length, 1);
    await signIn(own.id);
    await ticks(3);
    assert.equal(h.tmux.sessions.length, 2);
    h.tmux.state.pane = IDLE;
    await ticks(2);
    const status = await h.orchestrator.status();
    assert.equal(status.state, 'idle');
    assert.equal(status.error, null);
    assert.equal(status.session?.accountId, own.id);
  });

  it('starts at once, and only once, after a sign-in in the dashboard', async () => {
    // Restarts of the guard's own keep minutes apart.
    await h.orchestrator.restart({ by: 'admin' });
    h.tmux.state.pane = EXPIRED;
    await ticks(3);
    const before = await h.orchestrator.status();
    assert.equal(before.state, 'needs_login');
    assert.equal(before.screen, 'login');
    const { length } = h.tmux.sessions;
    const { kills } = h.tmux.state;
    const kill = h.tmux.killSession;
    /** @type {string[]} */
    const during = [];
    h.tmux.killSession = async () => {
      const { state, error, screen } = await h.orchestrator.status();
      during.push(`${state} ${error} ${screen}`);
      await kill();
    };

    h.clock.advance(1000);
    await signInOutside(own.id);
    await waitUntil(() => h.tmux.sessions.length === length + 1);
    assert.deepEqual(during, ['starting null null']);
    const event = h.recorded.findLast(
      item => item.type === 'orchestrator.state'
    );
    assert.equal(event?.data.state, 'starting');
    assert.equal(event?.data.accountId, own.id);

    h.tmux.state.pane = IDLE;
    await signInOutside(own.id);
    await ticks(3);
    assert.equal(h.tmux.sessions.length, length + 1);
    assert.equal(h.tmux.state.kills, kills + 1);
  });

  it('starts at once on a key added while it waits without an account', async () => {
    await h.services.accounts.remove(own.id);
    await h.services.settings.update('orchestrator', { account: null });
    // Restarts of the guard's own keep minutes apart.
    await h.orchestrator.restart({ by: 'admin' });
    h.tmux.state.pane = EXPIRED;
    await ticks(3);
    const before = await h.orchestrator.status();
    assert.equal(before.state, 'needs_login');
    assert.equal(before.session?.accountId, null);
    const { length } = h.tmux.sessions;

    h.clock.advance(1000);
    // The dashboard stores the reviewed terms with the account.
    const key = await h.services.kv.transaction(addKey);
    await waitUntil(async () => {
      const { session } = await h.orchestrator.status();
      return session?.accountId === key.id;
    });
    const { state } = await h.orchestrator.status();
    assert.equal(state, 'starting');
    assert.equal(h.tmux.sessions.length, length + 1);
  });

  for (const limited of [true, false]) {
    it(`blames no new key for ${limited ? 'the limit' : 'the failure'} of the old one`, async () => {
      const { accounts } = h.services;
      const { id, secret } = await addKey();
      await accounts.update(id, { secret: 'new' });
      const limit = /** @type {any} */ ({
        text: 'limit',
        resetsAt: h.clock.now() + MIN,
      });
      await h.orchestrator.runtime.blameAccount(
        { id, held: secret.fingerprint },
        'it failed',
        limited ? limit : null
      );
      const after = await accounts.get(id);
      assert.equal(after.cooldownUntil, null);
      assert.equal(after.lastError, null);
    });
  }

  it('starts at once when nothing ran for want of a login', async () => {
    await h.services.accounts.setError(own.id, 'Not signed in', {
      failure: 'auth',
    });
    h.tmux.state.alive = false;
    await ticks(30);
    const before = await h.orchestrator.status();
    assert.equal(before.session, null);
    assert.equal(h.tmux.sessions.length, 1);
    h.clock.advance(1000);
    await signInOutside(own.id);
    await waitUntil(async () => {
      const { state } = await h.orchestrator.status();
      return state === 'starting';
    });
    const { error } = await h.orchestrator.status();
    assert.equal(error, null);
    assert.equal(h.tmux.sessions.length, 2);
  });

  it('keeps its session when another account signs in', async () => {
    const other = await addLogin('spare');
    h.tmux.state.pane = EXPIRED;
    await ticks(3);
    h.clock.advance(1000);
    await signInOutside(other.id);
    const status = await h.orchestrator.status();
    assert.equal(status.state, 'needs_login');
    assert.equal(h.tmux.sessions.length, 1);
  });

  it('waits after a sign-in in the dashboard while someone types', async () => {
    h.tmux.state.pane = claudeScreen([...message('go on'), NOTICE], {
      input: 'my careful draft',
      footer: FOOTER,
    });
    await ticks(3);
    h.clock.advance(1000);
    await signInOutside(own.id);
    assert.equal(h.tmux.sessions.length, 1);
    h.tmux.state.pane = EXPIRED;
    await ticks();
    assert.equal(h.tmux.sessions.length, 2);
  });

  it('goes on in the same session once someone signs in there', async () => {
    h.tmux.state.pane = EXPIRED;
    await ticks(3);
    const refused = await h.services.accounts.get(own.id);
    assert.equal(refused.lastErrorClass, 'auth');
    await signIn(own.id);
    h.tmux.state.pane = IDLE;
    await ticks(3);
    const status = await h.orchestrator.status();
    assert.equal(status.state, 'idle');
    assert.equal(status.error, null);
    assert.equal(h.tmux.sessions.length, 1);
    const account = await h.services.accounts.get(own.id);
    assert.equal(account.lastError, null);
  });

  it('holds the fresh session while the prompt has a draft', async () => {
    const draft = claudeScreen([...message('go on'), NOTICE], {
      input: 'my careful draft',
      footer: FOOTER,
    });
    h.tmux.state.pane = draft;
    await ticks(40);
    await signIn(own.id);
    await ticks(3);
    assert.equal(h.tmux.sessions.length, 1);
    h.tmux.state.pane = EXPIRED;
    await ticks(3);
    assert.equal(h.tmux.sessions.length, 2);
  });

  it('starts a fresh session once a refused key is replaced', async () => {
    const key = await addKey();
    await h.services.settings.update('orchestrator', { account: key.id });
    await h.orchestrator.restart({ by: 'admin' });
    h.tmux.state.pane = EXPIRED;
    await ticks(40);
    const before = h.tmux.sessions.length;
    assert.match(
      String(alerts().at(-1)?.data.text),
      /account "key" is signed out.*\nTo do: .*vespiary accounts update ac_/
    );
    await h.services.accounts.update(key.id, { secret: 'new' });
    await ticks(2);
    assert.equal(h.tmux.sessions.length, before + 1);
  });

  for (const allowed of [true, false]) {
    it(`${allowed ? 'moves to' : 'does not take'} another account when failover is ${allowed ? 'on' : 'off'}`, async () => {
      const other = await addLogin('spare');
      await h.services.settings.update('orchestrator', {
        accountFailover: allowed,
      });
      await h.orchestrator.restart({ by: 'admin' });
      h.tmux.state.pane = EXPIRED;
      await ticks(3);
      const status = await h.orchestrator.status();
      assert.equal(status.session?.accountId, allowed ? other.id : own.id);
      assert.equal(status.state, allowed ? 'starting' : 'needs_login');
    });
  }

  it('keeps a draft when another account could take over', async () => {
    await addLogin('spare');
    await h.services.settings.update('orchestrator', { accountFailover: true });
    await h.orchestrator.restart({ by: 'admin' });
    h.tmux.state.pane = claudeScreen([...message('go on'), NOTICE], {
      input: 'my careful draft',
      footer: FOOTER,
    });
    await ticks(4);
    const status = await h.orchestrator.status();
    assert.equal(status.session?.accountId, own.id);
    assert.match(String(status.error), /draft in prompt/);
  });

  it('ignores an old notice a resumed conversation shows for a moment', async () => {
    h.tmux.state.pane = claudeScreen([...message('go on'), NOTICE]);
    await ticks();
    h.tmux.state.pane = IDLE;
    await ticks(2);
    const account = await h.services.accounts.get(own.id);
    assert.equal(account.lastError, null);
    assert.equal(alerts().length, 0);
  });

  it('tries the current login before it blames it for a screen from before a daemon restart', async () => {
    await h.orchestrator.stop();
    h.tmux.state.pane = EXPIRED;
    await signIn(own.id);
    h.clock.advance(MIN);
    await h.orchestrator.start();
    await ticks(3);
    const trusted = await h.services.accounts.get(own.id);
    assert.equal(trusted.lastError, null);
    assert.equal(h.tmux.sessions.length, 2);

    h.tmux.state.pane = EXPIRED;
    await ticks(3);
    const refused = await h.services.accounts.get(own.id);
    assert.equal(refused.lastErrorClass, 'auth');
    assert.equal(h.tmux.sessions.length, 2);
  });

  for (const [name, text, hints] of /** @type {const} */ ([
    ['Claude Code', EXPIRED, CLAUDE],
    [
      'Codex',
      codex(
        '■ Your access token could not be refreshed because you have since logged out or\nsigned in to another account. Please sign in again.'
      ),
      CODEX,
    ],
  ])) {
    it(`does not blame a new login when ${name} still refuses the one before it`, async () => {
      h.provider.paneHints = hints;
      await h.services.accounts.setError(own.id, 'Authentication failed');
      await ticks(3);
      await signIn(own.id);
      await ticks(180);
      assert.equal(h.tmux.sessions.length, 1);

      h.tmux.state.pane = text;
      await ticks(2);
      assert.equal(h.tmux.sessions.length, 2);
      const jobs = await h.services.accounts.resolve('claude', {
        pinned: own.id,
      });
      assert.equal(jobs.account?.id, own.id);
      assert.equal(alerts().length, 0);
      const status = await h.orchestrator.status();
      assert.equal(status.error, null);
    });
  }

  it('blames the new login once a fresh session is refused too, even if its CLI rewrites the file', async () => {
    await ticks(60);
    await signIn(own.id);
    h.tmux.state.pane = EXPIRED;
    await ticks(2);
    assert.equal(h.tmux.sessions.length, 2);

    h.tmux.state.pane = EXPIRED;
    await ticks();
    await signIn(own.id);
    await ticks(60);
    const refused = await h.services.accounts.get(own.id);
    assert.equal(refused.lastErrorClass, 'auth');
    assert.equal(h.tmux.sessions.length, 2);
    assert.equal(alerts().length, 1);
  });

  it('does not blame a new key for the refusal of the one before it', async () => {
    const key = await addKey();
    await h.services.settings.update('orchestrator', { account: key.id });
    await h.orchestrator.restart({ by: 'admin' });
    // The session picks the new key up once its prompt is empty.
    h.tmux.state.pane = claudeScreen(EARLIER, { input: 'my careful draft' });
    await h.services.accounts.update(key.id, { secret: 'new' });
    await ticks(60);
    const before = h.tmux.sessions.length;
    h.tmux.state.pane = EXPIRED;
    await ticks(2);
    assert.equal(h.tmux.sessions.length, before + 1);
    const trusted = await h.services.accounts.get(key.id);
    assert.equal(trusted.lastError, null);

    h.tmux.state.pane = EXPIRED;
    await ticks(60);
    const refused = await h.services.accounts.get(key.id);
    assert.equal(refused.lastErrorClass, 'auth');
    assert.equal(h.tmux.sessions.length, before + 1);
  });

  it('tries a new login of its own before it moves to another provider', async () => {
    const { accounts, settings } = h.services;
    await reviewedAccount(h.services, {
      provider: 'grok',
      label: 'grok',
      authKind: 'api_key',
      secret: 'test',
    });
    accounts.registerTester('grok', async () => ({ ok: true }));
    await settings.update('orchestrator', { fallbacks: ['grok'] });
    await ticks(60);
    await signIn(own.id);
    h.tmux.state.pane = claudeScreen([...message('go on'), NOTICE], {
      input: 'my careful draft',
      footer: FOOTER,
    });
    await ticks(3);
    const waiting = await h.orchestrator.status();
    assert.equal(waiting.error, 'account work is signed out');
    h.tmux.state.pane = EXPIRED;
    await ticks();
    const fresh = await h.orchestrator.status();
    assert.equal(fresh.session?.accountId, own.id);
    assert.equal(h.tmux.sessions.length, 2);

    h.tmux.state.pane = EXPIRED;
    await ticks(4);
    const moved = await h.orchestrator.status();
    assert.equal(moved.session?.provider, 'grok');
  });

  it('keeps a draft before it tries a new login, and says what it waits for', async () => {
    await ticks(60);
    await signIn(own.id);
    h.tmux.state.pane = claudeScreen([...message('go on'), NOTICE], {
      input: 'my careful draft',
      footer: FOOTER,
    });
    await ticks(30);
    assert.equal(h.tmux.sessions.length, 1);
    assert.equal(alerts().length, 1);
    const trusted = await h.services.accounts.get(own.id);
    assert.equal(trusted.lastError, null);
    h.tmux.state.pane = EXPIRED;
    await ticks();
    assert.equal(h.tmux.sessions.length, 2);
  });

  it('keeps the session while its account cannot start another', async () => {
    await ticks(60);
    await signIn(own.id);
    await h.services.accounts.setCooldown(own.id, {
      until: h.clock.now() + 10 * MIN,
      error: 'usage limit',
    });
    h.tmux.state.pane = EXPIRED;
    await ticks(30);
    const waiting = await h.orchestrator.status();
    assert.equal(waiting.state, 'needs_login');
    assert.equal(h.tmux.sessions.length, 1);
    await ticks(90);
    assert.equal(h.tmux.sessions.length, 2);
  });
});
