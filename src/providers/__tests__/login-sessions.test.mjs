import assert from 'node:assert/strict';
import {
  chmod,
  stat,
  symlink,
  rename,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { hasErrorCode } from '#core/errors.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { runCommand } from '#core/process.mjs';
import { createTmux } from '#orchestrator/tmux/client.mjs';
import { shortDirectory } from '#test/temp.mjs';
import { waitUntil } from '#test/wait.mjs';

import { accountHome } from '../accounts.mjs';
import { createLoginSessions } from '../login-sessions.mjs';
import {
  clearStaleLogins,
  startPipeTerminal,
  startTmuxTerminal,
} from '../login-terminal.mjs';
import { getProvider } from '../registry.mjs';
import { createAccountTester } from '../testers.mjs';

/** @import { LoginSessions } from '../login-sessions.mjs' */
/** @import { LoginTerminalFactory } from '../types.d.ts' */
/** @import { Account } from '#services/types.d.ts' */
/**
 * @import {
 *   LoginOwner,
 *   LoginSessionView,
 *   LoginTerminal,
 *   LoginTerminalOptions,
 * } from '../types.d.ts'
 */

const FAKE_LOGIN = fileURLToPath(import.meta.resolve('#test/fake-login.mjs'));

const OWNER = /** @type {LoginOwner} */ ({
  actor: 'token:script',
  personId: 'pe_1',
  tokenId: 't_1',
  via: 'token',
  key: 'token:t_1',
});

/** @type {string} */
let home;

before(async () => {
  home = await mkdtemp(join(tmpdir(), 'vsp-login-'));
});

after(async () => {
  await rm(home, { recursive: true, force: true });
});

const tmuxVersion = await runCommand('tmux', ['-V']);
const tmuxMissing = tmuxVersion.code !== 0;

let counter = 0;

/**
 * A fresh account, with the fake CLI's behaviour in its home.
 *
 * @param {Partial<Account>} fields - Provider and auth kind
 * @param {Record<string, unknown>} [behaviour] - fake-login.json
 * @returns {Promise<Account>} The account
 */
const makeAccount = async (fields, behaviour = {}) => {
  counter += 1;
  const account = /** @type {Account} */ ({
    id: `acc_${counter}`,
    label: `test${counter}`,
    enabled: true,
    secret: { set: false, fingerprint: null },
    ...fields,
  });
  const dir = accountHome(home, account.id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, 'fake-login.json'), JSON.stringify(behaviour));

  return account;
};

/**
 * The `providers` settings: every CLI is the fake.
 *
 * @returns {Promise<{ claude: { command: string;
 * };
 * codex: { command: string;
 * };
 * grok: { command: string;
 * via: string;
 * };
 * copilot: { command: string;
 * };
 * }>}
 */
const providers = async () => ({
  claude: { command: FAKE_LOGIN },
  codex: { command: FAKE_LOGIN },
  grok: { command: FAKE_LOGIN, via: 'cli' },
  copilot: { command: FAKE_LOGIN },
});

/**
 * Sign-ins over pipes (or tmux) with the fake CLI, real account testers and
 * recorded audit rows and credential updates.
 *
 * @param {{ timeoutMs?: number, terminals?: LoginTerminalFactory, holds?: () => Promise<boolean> }} [options] - Timings, the
 * terminal and whether who started it is an owner still
 * @returns {{logins: LoginSessions, audits: any[], updates: {id: string,
 * secret: string}[], finished: string[], signedIn: string[], start: (account:
 * Account, method?: string) => Promise<LoginSessionView>, until: (id: string,
 * states: string[]) => Promise<LoginSessionView>}}
 */
const setup = (options = {}) => {
  /** @type {any[]} */
  const audits = [];
  /** @type {{ id: string, secret: string }[]} */
  const updates = [];
  /** @type {string[]} */
  const finished = [];
  /** @type {string[]} */
  const signedIn = [];
  /** @type {Map<string, Account>} */
  const accounts = new Map();
  const logins = createLoginSessions({
    services: /** @type {any} */ ({
      audit: { record: async (/** @type {any} */ entry) => audits.push(entry) },
      accounts: {
        update: async (/** @type {string} */ id, /** @type {any} */ patch) => {
          updates.push({ id, secret: patch.secret });
        },
        test: async (
          /** @type {string} */ id,
          /** @type {string | undefined} */ stage
        ) => {
          const account = /** @type {Account} */ (accounts.get(id));
          const tester = createAccountTester(getProvider(account.provider), {
            home,
            providers,
          });
          const secret = updates.findLast(item => item.id === id)?.secret;

          return tester(account, secret ?? null, stage);
        },
      },
    }),
    log: { info: () => {}, warn: () => {} },
    clock: { now: () => Date.now() },
    home,
    providers,
    terminals: options.terminals ?? startPipeTerminal,
    onFinished: provider => finished.push(provider),
    onSignedIn: id => signedIn.push(id),
    pollMs: 20,
    timeoutMs: options.timeoutMs ?? 20_000,
    retainMs: 60_000,
  });

  /**
   * Starts a sign-in of an account the manager can test.
   *
   * @param {Account} account - The account
   * @param {string} [method] - The method
   * @returns {Promise<LoginSessionView>} The session
   */
  const start = (account, method) => {
    accounts.set(account.id, account);

    const owner = options.holds ? { ...OWNER, holds: options.holds } : OWNER;

    return logins.start(account, { method, owner });
  };

  /**
   * Waits until the session is in one of the states.
   *
   * @param {string} id - The session
   * @param {string[]} states - The states
   * @returns {Promise<LoginSessionView>} The session then
   */
  const until = async (id, states) => {
    await waitUntil(() => states.includes(logins.get(id, OWNER).state), {
      what: `sign-in ${states.join(' or ')}`,
    });

    return logins.get(id, OWNER);
  };

  return { logins, audits, updates, finished, signedIn, start, until };
};

describe('guided sign-in', () => {
  it('shows the link and code of a device flow, then tests the account', async () => {
    const t = setup();
    const account = await makeAccount({
      provider: 'codex',
      authKind: 'cli_login',
    });
    const started = await t.start(account);
    assert.equal(started.state, 'starting');
    assert.equal(started.method, 'device');

    const waiting = await t.until(started.id, ['waiting_for_user']);
    // The decoy link on another host is never shown.
    assert.equal(waiting.url, 'https://auth.openai.com/codex/device');
    assert.equal(waiting.userCode, 'ABCD-12345');

    await writeFile(join(accountHome(home, account.id), 'approved'), '');
    const done = await t.until(started.id, ['done', 'failed']);
    assert.equal(done.state, 'done', done.detail ?? '');
    assert.equal(done.url, null);
    assert.equal(done.userCode, null);
    assert.deepEqual(t.finished, ['codex']);
    assert.deepEqual(t.signedIn, [account.id]);
    assert.deepEqual(
      t.audits.map(entry => [entry.action, entry.target, entry.data]),
      [
        [
          'account.login.start',
          account.id,
          { method: 'device', state: 'starting' },
        ],
        [
          'account.login.finish',
          account.id,
          { method: 'device', state: 'done' },
        ],
      ]
    );
    assert.doesNotMatch(JSON.stringify(t.audits), /openai|ABCD/);
  });

  for (const entry of ['.', 'config.json', 'settings.json']) {
    it(`refuses a linked Copilot ${entry} before starting`, async () => {
      const t = setup();
      const account = await makeAccount({
        provider: 'copilot',
        authKind: 'cli_login',
      });
      const path = join(accountHome(home, account.id), entry);
      const target = `${path}-outside`;
      if (entry === '.') {
        await rename(path, target);
      } else {
        await writeFile(target, '{}');
      }
      await symlink(target, path);
      try {
        await assert.rejects(t.start(account), /unsafe/);
      } finally {
        await t.logins.stopAll();
      }
    });
  }

  it('tightens an existing Copilot home and token on replacement', async () => {
    const t = setup();
    const account = await makeAccount({
      provider: 'copilot',
      authKind: 'cli_login',
    });
    const dir = accountHome(home, account.id);
    const file = join(dir, 'config.json');
    await chmod(dir, 0o755);
    await writeFile(file, '{}');
    await chmod(file, 0o644);
    await writeFile(join(dir, 'approved'), '');
    const started = await t.start(account);
    const done = await t.until(started.id, ['done', 'failed']);
    assert.equal(done.state, 'done');
    const directory = await stat(dir);
    const token = await stat(file);
    assert.equal(token.mode & 0o777, 0o600);
    assert.equal(directory.mode & 0o777, 0o700);
  });

  it('keeps the previous Copilot login when its starter is no owner any more', async () => {
    const t = setup({ holds: async () => false });
    const account = await makeAccount({
      provider: 'copilot',
      authKind: 'cli_login',
    });
    const dir = accountHome(home, account.id);
    await writeFile(join(dir, 'config.json'), '{}');
    await writeFile(join(dir, 'approved'), '');
    const started = await t.start(account);
    const done = await t.until(started.id, ['done', 'failed']);
    assert.equal(done.state, 'failed');
    assert.match(done.detail ?? '', /not an owner any more/);
    const saved = await readFile(join(dir, 'config.json'), 'utf8');
    assert.equal(saved, '{}');
  });

  it('accepts a Copilot username differing only in case', async () => {
    const t = setup();
    const account = await makeAccount(
      { provider: 'copilot', authKind: 'cli_login' },
      { mode: 'caseOnly' }
    );
    await writeFile(join(accountHome(home, account.id), 'approved'), '');
    const started = await t.start(account);
    const done = await t.until(started.id, ['done', 'failed']);
    assert.equal(done.state, 'done', done.detail ?? '');
  });

  for (const mode of [
    'noop',
    'other',
    'legacy',
    'unchanged',
    'unchangedWithEmpty',
    'unchangedOtherUser',
    'unchangedOtherHost',
    'multiUserReuse',
    'kelvin',
    'dotless',
    'dotted',
    'doubleHyphen',
    ...['9d', '90', '9f', '98', '9e', '9b'].flatMap(open =>
      ['9c', 'c29c', '1b5c'].map(end => `raw-${open}-${end}`)
    ),
    'splitOsc',
    'splitDcs',
    'splitApc',
    'splitEsc',
    'hiddenDcs',
    'hiddenOsc',
    'ansiMismatch',
    'unparseable',
    'verificationFailure',
  ]) {
    it(`keeps the previous Copilot login on ${mode} success`, async () => {
      const t = setup();
      const account = await makeAccount(
        { provider: 'copilot', authKind: 'cli_login' },
        { mode }
      );
      const dir = accountHome(home, account.id);
      const file = join(dir, 'config.json');
      const host =
        mode === 'unchangedOtherHost'
          ? 'https://example.org'
          : 'https://github.com';
      const login = mode === 'unchangedOtherUser' ? 'bob' : 'octocat';
      const users = [{ host, login }];
      if (mode === 'multiUserReuse') {
        users.push({ host, login: 'bob' });
      }
      const previous = JSON.stringify({
        loggedInUsers: users,
        authTokens: {
          [`${host}:${login}:github`]: {
            token: mode.startsWith('unchanged') ? 'gho_fake' : 'old',
          },
          ...(mode === 'multiUserReuse' && {
            'https://github.com:bob:github': { token: 'gho_fake' },
          }),
          ...(mode === 'unchangedWithEmpty' && {
            'https://github.com:other:github': { token: '' },
          }),
        },
      });
      await writeFile(file, previous);
      await writeFile(join(dir, 'approved'), '');
      const started = await t.start(account);
      const done = await t.until(started.id, ['done', 'failed']);
      assert.equal(done.state, 'failed');
      const saved = await readFile(file, 'utf8');
      assert.equal(saved, previous);
      if (mode === 'legacy') {
        assert.match(done.detail ?? '', /missing Copilot token/);
      }
      if (mode === 'verificationFailure') {
        const during = await readFile(join(dir, 'during-test'), 'utf8');
        assert.equal(during, previous);
        assert.match(done.detail ?? '', /not logged in/);
      }
    });
  }

  for (const provider of ['copilot', 'codex', 'grok']) {
    it(`holds ${provider} until its stubborn descendant stops`, async () => {
      const t = setup();
      const account = await makeAccount(
        { provider, authKind: 'cli_login' },
        { mode: 'descendant' }
      );
      const beat = join(accountHome(home, account.id), 'heartbeat');
      const started = await t.start(account);
      try {
        await waitUntil(() => pathExists(beat));
        const cancelled = t.logins.cancel(started.id, OWNER);
        await assert.rejects(t.start(account), /still being stopped/);
        assert.equal(t.logins.holds(account.id), true, 'it may still write');
        await cancelled;
        assert.equal(t.logins.holds(account.id), false);
        const beforeStop = await stat(beat);
        await sleep(120);
        const afterStop = await stat(beat);
        assert.equal(afterStop.mtimeMs, beforeStop.mtimeMs);
        await t.start(account);
      } finally {
        await t.logins.stopAll();
      }
    });
  }

  it('keeps an expired pipe login reserved until shutdown completes', async () => {
    const t = setup({ timeoutMs: 1000 });
    const account = await makeAccount(
      { provider: 'copilot', authKind: 'cli_login' },
      { mode: 'descendant' }
    );
    const dir = accountHome(home, account.id);
    const started = await t.start(account);
    try {
      await waitUntil(() => pathExists(join(dir, 'heartbeat')));
      await t.until(started.id, ['expired']);
      await assert.rejects(t.start(account), /still being stopped/);
      await assert.rejects(
        t.logins.cancelAccount(account.id),
        error => hasErrorCode(error, 'E_NOT_FOUND'),
        'it ended by itself'
      );
    } finally {
      await t.logins.stopAll();
    }
    const files = await readdir(dir);
    assert.ok(!files.some(name => name.startsWith('.login-')));
  });

  it("prepares Copilot's private home and verifies its saved device login", async () => {
    const t = setup();
    const account = await makeAccount({
      provider: 'copilot',
      authKind: 'cli_login',
    });
    const settings = join(accountHome(home, account.id), 'settings.json');
    await writeFile(settings, '{"theme":"dark"}');
    const started = await t.start(account);
    const waiting = await t.until(started.id, ['waiting_for_user', 'failed']);
    assert.equal(waiting.state, 'waiting_for_user', waiting.detail ?? '');
    assert.equal(waiting.url, 'https://github.com/login/device');
    assert.equal(waiting.userCode, 'WXYZ-1234');

    await writeFile(join(accountHome(home, account.id), 'approved'), '');
    const done = await t.until(started.id, ['done', 'failed']);
    assert.equal(done.state, 'done', done.detail ?? '');
    assert.equal(done.detail, 'logged in');
    const saved = await readFile(settings, 'utf8');
    assert.deepEqual(JSON.parse(saved), {
      theme: 'dark',
      storeTokenPlaintext: true,
    });
    assert.doesNotMatch(JSON.stringify([done, t.audits]), /gho_fake/);
  });

  it('leaves unreadable Copilot settings intact and releases the sign-in', async () => {
    const t = setup();
    const account = await makeAccount({
      provider: 'copilot',
      authKind: 'cli_login',
    });
    const settings = join(accountHome(home, account.id), 'settings.json');
    await writeFile(settings, '{broken');
    await assert.rejects(t.start(account), /cannot read Copilot settings/);
    const saved = await readFile(settings, 'utf8');
    assert.equal(saved, '{broken');
    await writeFile(settings, '{}');
    const started = await t.start(account);
    await t.logins.cancelAccount(account.id);
    assert.ok(started.id);
  });

  it('rejects a successful Copilot exit without a stored token', async () => {
    const t = setup();
    const account = await makeAccount(
      { provider: 'copilot', authKind: 'cli_login' },
      { mode: 'fail' }
    );
    await writeFile(join(accountHome(home, account.id), 'approved'), '');
    const started = await t.start(account);
    const done = await t.until(started.id, ['done', 'failed']);
    assert.equal(done.state, 'failed');
    assert.deepEqual(t.signedIn, []);
    assert.match(done.detail ?? '', /not logged in/);
  });

  it('takes the pasted code of a paste flow', async () => {
    const t = setup();
    const account = await makeAccount({
      provider: 'claude',
      authKind: 'cli_login',
    });
    const started = await t.start(account);
    assert.equal(started.method, 'claudeai');
    const waiting = await t.until(started.id, ['waiting_for_code']);
    assert.match(
      waiting.url ?? '',
      /^https:\/\/claude\.com\/cai\/oauth\/authorize\?/
    );
    assert.equal(waiting.userCode, null);

    await assert.rejects(
      t.logins.submitCode(started.id, OWNER, 'not a code; rm -rf /'),
      error => hasErrorCode(error, 'E_INVALID')
    );
    const sent = await t.logins.submitCode(
      started.id,
      OWNER,
      'good-code#state'
    );
    assert.equal(sent.state, 'verifying');
    assert.equal(sent.url, null);

    const done = await t.until(started.id, ['done', 'failed']);
    assert.equal(done.state, 'done', done.detail ?? '');
    const files = await readdir(accountHome(home, account.id));
    assert.ok(files.includes('.credentials.json'));
  });

  it('asks for the code only once the CLI prompts for it', async () => {
    const t = setup();
    const account = await makeAccount(
      { provider: 'claude', authKind: 'cli_login' },
      { holdPrompt: true }
    );
    const started = await t.start(account);
    const linked = await t.until(started.id, ['waiting_for_user']);
    assert.match(linked.url ?? '', /^https:\/\/claude\.com\//);
    await assert.rejects(
      t.logins.submitCode(started.id, OWNER, 'good-code#state'),
      error => hasErrorCode(error, 'E_CONFLICT'),
      'a code pasted before the prompt would be lost'
    );

    await writeFile(join(accountHome(home, account.id), 'show-prompt'), '');
    await t.until(started.id, ['waiting_for_code']);
    await t.logins.submitCode(started.id, OWNER, 'good-code#state');
    const done = await t.until(started.id, ['done', 'failed']);
    assert.equal(done.state, 'done', done.detail ?? '');
  });

  it('fails on a code the provider refuses', async () => {
    const t = setup();
    const account = await makeAccount({
      provider: 'claude',
      authKind: 'cli_login',
    });
    const started = await t.start(account, 'console');
    await t.until(started.id, ['waiting_for_code']);
    await t.logins.submitCode(started.id, OWNER, 'wrong-code#state');
    const failed = await t.until(started.id, ['failed', 'done']);
    assert.equal(failed.state, 'failed');
    assert.match(failed.detail ?? '', /did not accept the code/);
  });

  it('stores the token of claude setup-token as the account secret', async () => {
    const t = setup();
    const account = await makeAccount({
      provider: 'claude',
      authKind: 'oauth_token',
    });
    const started = await t.start(account);
    assert.equal(started.method, 'setup-token');
    assert.equal(started.kind, 'token');
    await t.until(started.id, ['waiting_for_code']);
    await t.logins.submitCode(started.id, OWNER, 'good-code#state');
    const done = await t.until(started.id, ['done', 'failed']);
    assert.equal(done.state, 'done', done.detail ?? '');
    assert.deepEqual(t.updates, [
      {
        id: account.id,
        secret: 'sk-ant-oat01-FAKEtokenFAKEtokenFAKEtoken_-0123',
      },
    ]);
    assert.doesNotMatch(JSON.stringify(done), /sk-ant/);
  });

  it('cancels a sign-in and allows another one after', async () => {
    const t = setup();
    const account = await makeAccount(
      { provider: 'codex', authKind: 'cli_login' },
      { mode: 'hang' }
    );
    const started = await t.start(account);
    await assert.rejects(
      t.logins.start(account, { owner: { ...OWNER, key: 'web:other' } }),
      error => hasErrorCode(error, 'E_CONFLICT')
    );
    const cancelled = await t.logins.cancel(started.id, OWNER);
    assert.equal(cancelled.state, 'cancelled');
    const { action, actorPersonId, tokenId } = t.audits.at(-1);
    assert.deepEqual(
      [action, actorPersonId, tokenId],
      ['account.login.fail', OWNER.personId, OWNER.tokenId]
    );

    const again = await t.start(account);
    await t.logins.cancel(again.id, OWNER);
  });

  it('expires a sign-in nobody finishes', async () => {
    const t = setup({ timeoutMs: 300 });
    const account = await makeAccount(
      { provider: 'claude', authKind: 'cli_login' },
      { mode: 'hang' }
    );
    const started = await t.start(account);
    const expired = await t.until(started.id, ['expired']);
    assert.equal(expired.detail, 'the sign-in timed out');
    assert.equal(expired.url, null);
  });

  it('explains known failures and reports other exits', async () => {
    const t = setup();
    const refused = await makeAccount(
      { provider: 'codex', authKind: 'cli_login' },
      { mode: 'refuse' }
    );
    const first = await t.start(refused);
    const failed = await t.until(first.id, ['failed']);
    assert.match(failed.detail ?? '', /turn on device code login/);

    const broken = await makeAccount(
      { provider: 'codex', authKind: 'cli_login' },
      { mode: 'fail' }
    );
    const second = await t.start(broken);
    const exited = await t.until(second.id, ['failed']);
    assert.match(exited.detail ?? '', /exited with code 3/);
  });

  it('answers only the session that started it', async () => {
    const t = setup();
    const account = await makeAccount(
      { provider: 'codex', authKind: 'cli_login' },
      { mode: 'hang' }
    );
    const started = await t.start(account);
    const other = { ...OWNER, key: 'web:someone-else' };
    assert.throws(
      () => t.logins.get(started.id, other),
      error => hasErrorCode(error, 'E_NOT_FOUND')
    );
    await assert.rejects(t.logins.cancel(started.id, other), error =>
      hasErrorCode(error, 'E_NOT_FOUND')
    );
    await assert.rejects(
      t.logins.submitCode(started.id, OWNER, 'good-code#state'),
      error => hasErrorCode(error, 'E_CONFLICT')
    );
    await t.logins.stopAll();
    assert.equal(t.logins.get(started.id, OWNER).state, 'cancelled');
  });

  it('gives the link for a QR code only to its owner, and only while it shows one', async () => {
    const t = setup();
    const account = await makeAccount(
      { provider: 'codex', authKind: 'cli_login' },
      { mode: 'hang' }
    );
    const started = await t.start(account);
    assert.throws(
      () => t.logins.link(started.id, OWNER),
      error => hasErrorCode(error, 'E_CONFLICT')
    );

    await t.until(started.id, ['waiting_for_user']);
    assert.deepEqual(t.logins.link(started.id, OWNER), {
      url: 'https://auth.openai.com/codex/device',
      hosts: ['auth.openai.com'],
    });
    assert.throws(
      () => t.logins.link(started.id, { ...OWNER, key: 'web:someone-else' }),
      error => hasErrorCode(error, 'E_NOT_FOUND')
    );

    await t.logins.cancel(started.id, OWNER);
    assert.throws(
      () => t.logins.link(started.id, OWNER),
      error => hasErrorCode(error, 'E_CONFLICT')
    );
  });

  it('refuses accounts without a guided sign-in', async () => {
    const t = setup();
    const key = await makeAccount({ provider: 'codex', authKind: 'api_key' });
    await assert.rejects(t.start(key), /uses an API key/);
    const opencode = await makeAccount({
      provider: 'opencode',
      authKind: 'cli_login',
    });
    await assert.rejects(t.start(opencode), /own provider picker/);
    const perplexity = await makeAccount({
      provider: 'perplexity',
      authKind: 'cli_login',
    });
    await assert.rejects(t.start(perplexity), /no guided sign-in/);
    const codex = await makeAccount({
      provider: 'codex',
      authKind: 'cli_login',
    });
    await assert.rejects(t.start(codex, 'browser'), /unknown sign-in method/);
  });

  it('fails a sign-in whose CLI is missing', async () => {
    const account = await makeAccount({
      provider: 'grok',
      authKind: 'cli_login',
    });
    const logins = createLoginSessions({
      services: /** @type {any} */ ({ audit: { record: async () => {} } }),
      log: { info: () => {}, warn: () => {} },
      clock: { now: () => Date.now() },
      home,
      providers: async () => ({ grok: { command: '/nonexistent/grok' } }),
      terminals: startPipeTerminal,
      pollMs: 20,
    });
    await assert.rejects(
      logins.start(account, { owner: OWNER }),
      /Fix providers\.grok\.command/
    );
  });

  for (const prefix of process.platform === 'linux'
    ? ['short', 'long']
    : ['short']) {
    it(
      `runs a terminal flow in tmux with a ${prefix} private socket directory`,
      { skip: tmuxMissing && 'tmux is not installed' },
      async () => {
        await using resources = new AsyncDisposableStack();
        const directory = join(
          home,
          prefix === 'long' ? 'x'.repeat(120) : 'tmux'
        );
        await mkdir(directory);
        const parent = await shortDirectory(directory, resources);
        const socket = join(parent, 'tmux.sock');
        resources.defer(async () => {
          await runCommand('tmux', ['-S', socket, 'kill-server']);
        });
        const t = setup({
          terminals: options =>
            startTmuxTerminal(options, {
              runDir: home,
              tmux: createTmux({ socket, session: options.name }),
            }),
        });
        const account = await makeAccount({
          provider: 'claude',
          authKind: 'cli_login',
        });
        const started = await t.start(account);
        const waiting = await t.until(started.id, [
          'waiting_for_code',
          'failed',
        ]);
        assert.equal(waiting.state, 'waiting_for_code', waiting.detail ?? '');
        assert.match(waiting.url ?? '', /^https:\/\/claude\.com\//);
        await t.logins.submitCode(started.id, OWNER, 'good-code#state');
        const done = await t.until(started.id, ['done', 'failed']);
        assert.equal(done.state, 'done', done.detail ?? '');
        const left = await readdir(home);
        assert.equal(left.filter(name => name.endsWith('.env.json')).length, 0);
      }
    );
  }

  it('lets only one of two concurrent starts run', async () => {
    const t = setup();
    const account = await makeAccount(
      { provider: 'codex', authKind: 'cli_login' },
      { mode: 'hang' }
    );
    const pending = t.start(account);
    const results = await Promise.allSettled([
      t.logins.start(account, { owner: { ...OWNER, key: 'web:a' } }),
      t.logins.start(account, { owner: { ...OWNER, key: 'web:b' } }),
    ]);
    // The first start above still holds the account while it starts.
    assert.ok(results.every(result => result.status === 'rejected'));
    await pending;

    const other = await makeAccount(
      { provider: 'codex', authKind: 'cli_login' },
      { mode: 'hang' }
    );
    const pair = await Promise.allSettled([
      t.logins.start(other, { owner: { ...OWNER, key: 'web:a' } }),
      t.logins.start(other, { owner: { ...OWNER, key: 'web:b' } }),
    ]);
    const won = pair.filter(result => result.status === 'fulfilled');
    const lost = pair.filter(result => result.status === 'rejected');
    assert.equal(won.length, 1);
    assert.equal(lost.length, 1);
    assert.ok(hasErrorCode(lost[0].reason, 'E_CONFLICT'));
    await t.logins.stopAll();
  });

  it("replaces the caller's own running sign-in, and lets any admin cancel one by account", async () => {
    const t = setup();
    const account = await makeAccount(
      { provider: 'codex', authKind: 'cli_login' },
      { mode: 'hang' }
    );
    const first = await t.start(account);
    await t.until(first.id, ['waiting_for_user']);
    const second = await t.start(account);
    const replaced = t.logins.get(first.id, OWNER);
    assert.equal(replaced.state, 'cancelled');
    assert.equal(replaced.detail, 'replaced by a new sign-in');

    const cancelled = await t.logins.cancelAccount(account.id);
    assert.equal(cancelled.id, second.id);
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.url, null);
    await assert.rejects(t.logins.cancelAccount(account.id), error =>
      hasErrorCode(error, 'E_NOT_FOUND')
    );
  });
});

/**
 * A terminal that shows fixed output and exits as told, for states the fake
 * CLI cannot reach on cue.
 *
 * @param {{ output: string, exit?: { code: number | null } | null }} script
 * - What it shows and how it exits
 * @returns {{ factory: (options: LoginTerminalOptions) => Promise<LoginTerminal>,
 *   started: LoginTerminalOptions[], stopGate: PromiseWithResolvers<void> }}
 *   The factory, the options it got and a gate that holds `stop`
 */
const scriptedTerminals = script => {
  /** @type {LoginTerminalOptions[]} */
  const started = [];
  /** @type {PromiseWithResolvers<void>} */
  const stopGate = Promise.withResolvers();

  return {
    started,
    stopGate,
    factory: async options => {
      started.push(options);

      return {
        read: async () => script.output,
        writeLine: async () => {},
        exit: async () => script.exit ?? null,
        stop: () => stopGate.promise,
      };
    },
  };
};

/**
 * Sign-ins on a scripted terminal, with recorded credential updates.
 *
 * @param {ReturnType<typeof scriptedTerminals>} terminals - The terminals
 * @param {NodeJS.ProcessEnv} [env] - The daemon's environment
 * @returns {{logins: LoginSessions, updates: {id: string, secret: string}[]}}
 */
const scripted = (terminals, env) => {
  /** @type {any[]} */
  const updates = [];
  const logins = createLoginSessions({
    services: /** @type {any} */ ({
      audit: { record: async () => {} },
      accounts: {
        update: async (/** @type {string} */ id, /** @type {any} */ patch) => {
          updates.push({ id, patch });
        },
        test: async () => ({ ok: true, detail: 'ok' }),
      },
    }),
    log: { info: () => {}, warn: () => {} },
    clock: { now: () => Date.now() },
    home,
    providers,
    terminals: terminals.factory,
    env,
    pollMs: 20,
  });

  return { logins, updates };
};

describe('guided sign-in edge cases', () => {
  it('preserves exit 127 when the configured CLI still exists', async () => {
    const terminals = scriptedTerminals({ output: '', exit: { code: 127 } });
    terminals.stopGate.resolve();
    const { logins } = scripted(terminals);
    const account = await makeAccount({
      provider: 'copilot',
      authKind: 'cli_login',
    });
    const started = await logins.start(account, { owner: OWNER });
    await waitUntil(() => logins.get(started.id, OWNER).state === 'failed');
    assert.match(
      logins.get(started.id, OWNER).detail ?? '',
      /exited with code 127/
    );
  });

  it('scrubs terminal errors before showing sign-in details', async () => {
    const terminals = scriptedTerminals({
      /** @returns {string} The terminal output */
      get output() {
        throw new Error('Authorization: Bearer leaked glpat-hidden');
      },
    });
    terminals.stopGate.resolve();
    const { logins } = scripted(terminals);
    const account = await makeAccount({
      provider: 'claude',
      authKind: 'oauth_token',
    });
    const started = await logins.start(account, { owner: OWNER });
    await waitUntil(() => logins.get(started.id, OWNER).state === 'failed');
    const ended = logins.get(started.id, OWNER);
    assert.match(ended.detail ?? '', /redacted/);
    assert.doesNotMatch(JSON.stringify(ended), /leaked|hidden/);
  });

  it('stores no token when the sign-in is cancelled while it verifies', async () => {
    const terminals = scriptedTerminals({
      output:
        'Long-lived authentication token created\nYour OAuth token: sk-ant-oat01-AAAAAAAAAAAAAAAAAAAAAAAAAAAA\n',
      exit: { code: 0 },
    });
    const { logins, updates } = scripted(terminals);
    const account = await makeAccount({
      provider: 'claude',
      authKind: 'oauth_token',
    });
    const started = await logins.start(account, { owner: OWNER });
    await waitUntil(() => logins.get(started.id, OWNER).state === 'verifying');
    const cancelling = logins.cancel(started.id, OWNER);
    terminals.stopGate.resolve();
    await cancelling;
    // What the sign-in does once its CLI stopped are promise callbacks: one
    // event-loop turn runs them all.
    await setImmediate();
    assert.equal(logins.get(started.id, OWNER).state, 'cancelled');
    assert.deepEqual(updates, []);
  });

  it('keeps waiting for the code when a redraw hides the prompt', async () => {
    const link =
      'https://claude.com/cai/oauth/authorize?code=true&client_id=abc&state=xyz\n';
    let screen = `${link}Paste code here if prompted > `;
    let reads = 0;
    const terminals = scriptedTerminals({
      get output() {
        reads += 1;

        return screen;
      },
    });
    const { logins } = scripted(terminals);
    terminals.stopGate.resolve();
    const account = await makeAccount({
      provider: 'claude',
      authKind: 'cli_login',
    });
    const started = await logins.start(account, { owner: OWNER });
    await waitUntil(
      () => logins.get(started.id, OWNER).state === 'waiting_for_code'
    );

    screen = link;
    const seen = reads;
    // A tick reads only after the one before it finished, so a second read
    // means a tick that saw the redrawn screen has run.
    await waitUntil(() => reads > seen + 1);
    assert.equal(logins.get(started.id, OWNER).state, 'waiting_for_code');
    const sent = await logins.submitCode(started.id, OWNER, 'good-code#state');
    assert.equal(sent.state, 'verifying');
    await logins.stopAll();
  });

  it('shows a device link even when no code could be read', async () => {
    const terminals = scriptedTerminals({
      output: 'Open https://accounts.x.ai/device?user_code=xyz to sign in\n',
    });
    const { logins } = scripted(terminals);
    terminals.stopGate.resolve();
    const account = await makeAccount({
      provider: 'grok',
      authKind: 'cli_login',
    });
    const started = await logins.start(account, { owner: OWNER });
    await waitUntil(
      () => logins.get(started.id, OWNER).state === 'waiting_for_user'
    );
    const waiting = logins.get(started.id, OWNER);
    assert.equal(waiting.url, 'https://accounts.x.ai/device?user_code=xyz');
    assert.equal(waiting.userCode, null);
    await logins.stopAll();
  });

  it('gives the CLI a browser that opens nothing', async () => {
    const terminals = scriptedTerminals({ output: '' });
    const { logins } = scripted(terminals, {
      PATH: '/usr/bin',
      DISPLAY: ':0',
      BROWSER: 'firefox',
      ANTHROPIC_API_KEY: 'sk-daemon',
    });
    terminals.stopGate.resolve();
    const account = await makeAccount({
      provider: 'claude',
      authKind: 'cli_login',
    });
    await logins.start(account, { owner: OWNER });
    const [options] = terminals.started;
    assert.equal(options.env.BROWSER, 'true');
    assert.equal(options.env.DISPLAY, undefined);
    assert.equal(options.env.ANTHROPIC_API_KEY, undefined);
    await logins.stopAll();
  });

  it('ends the sign-ins a previous daemon left behind', async () => {
    /** @type {string[][]} */
    const calls = [];
    await clearStaleLogins({
      run: async args => {
        calls.push(args);
        throw new Error('no server running');
      },
    });
    assert.deepEqual(calls, [['kill-server']]);
  });
});
