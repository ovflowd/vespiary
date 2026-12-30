import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { once } from 'node:events';
import { rmSync, symlinkSync } from 'node:fs';
import fs, {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { readJson } from '#core/fs.mjs';
import { createPaths } from '#core/paths.mjs';
import { accountHome } from '#providers/accounts.mjs';
import { LOGIN_FILE_MAX_BYTES } from '#providers/constants.mjs';
import { blameLogin, loginKey, parseLogin } from '#providers/login-files.mjs';
import { getProvider } from '#providers/registry.mjs';
import { socketPath } from '#test/socket.mjs';

import {
  keepLoginsCurrent,
  returnLogin,
  triedLogins,
} from '../account-lending.mjs';
import { cleanup, removeCredentials } from '../cleanup.mjs';
import { ACCOUNT_DIR, FIX_ACCOUNT_DIR } from '../constants.mjs';
import { loadState, saveState } from '../state.mjs';
import { restoreBuiltinsAfter } from './fixtures/builtin-mocks.mjs';
import { claudeLogin, codexLogin, holds, LOGINS } from './fixtures/logins.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { ExecutorRuntime, TrackedJob } from '../types.d.ts' */

const ACCOUNT_ID = 'acc_1';

/**
 * An account whose login two running jobs hold a copy of.
 *
 * @param {TestContext} t - Cleans up after itself
 * @param {object} [input] - What the account holds
 * @param {string} [input.provider] - Its provider
 * @param {string} [input.file] - Its login file
 * @param {string} [input.text] - What the jobs were given
 * @returns {Promise<{ runtime: ExecutorRuntime; daemon: () => ExecutorRuntime; own: string; first: { item: TrackedJob; path: string; }; second: { item: TrackedJob; path: string; }; logged: string[]; home: string; }>}
 */
const lend = async (
  t,
  {
    provider = 'claude',
    file = '.credentials.json',
    text = claudeLogin('first'),
  } = {}
) => {
  const home = await mkdtemp(join(tmpdir(), 'vsp-lending-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const own = join(accountHome(home, ACCOUNT_ID), file);
  await mkdir(accountHome(home, ACCOUNT_ID), { recursive: true });
  await writeFile(own, text);
  /** @type {string[]} */
  const logged = [];
  /**
   * @param {unknown} data @param {string} message
   * @returns {number}
   */
  const log = (data, message) =>
    logged.push(`${message} ${JSON.stringify(data)}`);
  /**
   * A daemon with no job yet, as after a restart.
   * @returns {ExecutorRuntime}
   */
  const daemon = () =>
    /** @type {ExecutorRuntime} */ (
      /** @type {unknown} */ ({
        ctx: { clock: { now: () => Date.now() } },
        paths: {
          home,
          job: (/** @type {string} */ id) => ({ dir: join(home, 'jobs', id) }),
        },
        log: { info: log, warn: log },
        tracked: new Map(),
      })
    );
  const runtime = daemon();
  const login = parseLogin(text, getProvider(provider).storedLogin);
  /**
   * @param {string} id - The job
   * @returns {Promise<{ item: TrackedJob; path: string; }>}
   */
  const start = async id => {
    const dir = join(home, 'jobs', id, ACCOUNT_DIR);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, file), text);
    const item = /** @type {TrackedJob} */ (
      /** @type {unknown} */ ({
        id,
        pid: { pid: 1 },
        finishing: false,
        state: {
          job: { provider },
          phase: 'launched',
          secretFiles: [],
          lentLogin: {
            accountId: ACCOUNT_ID,
            files: { [file]: loginKey(login) },
            owners: { [file]: login.login?.owner ?? null },
          },
        },
      })
    );
    runtime.tracked.set(id, item);

    return { item, path: join(dir, file) };
  };
  const first = await start('job-1');
  const second = await start('job-2');

  return { runtime, daemon, own, first, second, logged, home };
};

/** Elsewhere there is no agent user, and what is in a folder is used by path. */
const NO_PATHS = {
  skip: process.platform !== 'linux' && 'needs paths through an open folder',
};

/** Whose login a link in a job's directory can lead to, seen from there. */
const RESERVED = {
  "another account's": '../../accounts/acc_2',
  "the daemon's own": '../../.claude',
};

/**
 * A login and settings that no job gets.
 *
 * @param {Awaited<ReturnType<typeof lend>>} lent - An account and its jobs
 * @param {string} target - Where they are, from a job's directory
 * @returns {Promise<{ plant: () => void; assertUntouched: () => Promise<void>; }>}
 */
const reserved = async ({ first }, target) => {
  const account = dirname(first.path);
  const dir = join(dirname(account), target);
  const files = {
    '.credentials.json': claudeLogin('reserved', { at: 5 }),
    'config.toml': 'settings',
  };
  await mkdir(dir);
  for (const [name, text] of Object.entries(files)) {
    await writeFile(join(dir, name), text);
  }

  return {
    /**
     * What any job can do once the daemon deleted the first job's home.
     * @returns {void}
     */
    plant: () => symlinkSync(target, account),
    assertUntouched: async () => {
      for (const [name, text] of Object.entries(files)) {
        await holds(join(dir, name), text);
      }
    },
  };
};

/**
 * Asserts whether the account is blamed when the first job is refused.
 *
 * @param {Awaited<ReturnType<typeof lend>>} lent - The account and its jobs
 * @param {boolean} expected - Whether it is
 */
const isBlamed = async ({ home, first }, expected) => {
  let blamed = false;
  const renewed = await blameLogin(
    accountHome(home, ACCOUNT_ID),
    { adapter: getProvider('claude'), tried: triedLogins(first.item) },
    async () => {
      blamed = true;
    }
  );
  assert.equal(blamed, expected);
  assert.equal(renewed, !expected);
};

const ENDED = { signedOut: false };

describe('returnLogin', () => {
  for (const [provider, { file, login, clear }] of Object.entries(LOGINS)) {
    const text = login('first');

    it(`keeps a ${provider} login only the job renewed, and nothing else of its file`, async t => {
      const own = JSON.stringify({ ...JSON.parse(text), kept: 'by its CLI' });
      const lent = await lend(t, { provider, file, text: own });
      const renewed = { ...JSON.parse(login('second', { at: 5 })), kept: 'no' };
      await writeFile(
        lent.first.path,
        JSON.stringify({ ...renewed, planted: { by: 'the agent' } })
      );
      await returnLogin(lent.runtime, lent.first.item, ENDED);
      const kept = await readJson(lent.own, null);
      assert.deepEqual(kept, { ...renewed, kept: 'by its CLI' });
      const { mode } = await stat(lent.own);
      assert.equal(mode & 0o777, 0o600);
      assert.doesNotMatch(lent.logged.join('\n'), /made-up/);
    });

    it(`never keeps a cleared ${provider} login`, async t => {
      const lent = await lend(t, { provider, file, text });
      const cleared = JSON.parse(text);
      clear(cleared);
      await writeFile(lent.first.path, JSON.stringify(cleared));
      await returnLogin(lent.runtime, lent.first.item, ENDED);
      await holds(lent.own, text);
    });

    it(`keeps the newer ${provider} login when both sides renewed`, async t => {
      const lent = await lend(t, { provider, file, text });
      const ours = login('ours', { at: 20 });
      await writeFile(lent.own, ours);
      await writeFile(lent.first.path, login('older', { at: 10 }));
      await returnLogin(lent.runtime, lent.first.item, ENDED);
      await holds(lent.own, ours);
      const newer = login('newer', { at: 30 });
      await writeFile(lent.second.path, newer);
      await returnLogin(lent.runtime, lent.second.item, ENDED);
      const kept = await readJson(lent.own, null);
      assert.deepEqual(kept, JSON.parse(newer));
    });
  }

  it('leaves the account alone when the job kept the login it was given', async t => {
    const lent = await lend(t);
    const renewed = claudeLogin('orchestrator', { at: 5 });
    await writeFile(lent.own, renewed);
    await returnLogin(lent.runtime, lent.first.item, ENDED);
    await holds(lent.own, renewed);
  });

  it('keeps the renewed login although the one of the first fix cannot be read', async t => {
    const lent = await lend(t);
    const { item, path } = lent.first;
    const text = codexLogin('first');
    const parsed = parseLogin(text, getProvider('codex').storedLogin);
    const own = accountHome(lent.home, 'acc_fix');
    const copies = join(dirname(dirname(path)), FIX_ACCOUNT_DIR);
    for (const dir of [own, copies]) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'auth.json'), text);
    }
    await chmod(join(copies, 'auth.json'), 0);
    item.state.fixLogin = {
      accountId: 'acc_fix',
      provider: 'codex',
      files: { 'auth.json': loginKey(parsed) },
    };
    const renewed = claudeLogin('second', { at: 5 });
    await writeFile(path, renewed);
    // The error keeps the copies of a job that is only put off.
    await assert.rejects(returnLogin(lent.runtime, item, ENDED));
    await holds(lent.own, renewed);
  });

  it('takes nothing from a job that was signed out', async t => {
    const text = claudeLogin('first');
    const lent = await lend(t, { text });
    lent.runtime.tracked.clear();
    await writeFile(lent.first.path, claudeLogin('refused', { at: 5 }));
    await returnLogin(lent.runtime, lent.first.item, { signedOut: true });
    await holds(lent.own, text);
  });

  it("never takes back Copilot's config.json, which also holds trusted folders", async t => {
    const text = '{"logged_in_users":[{"login":"octocat"}]}';
    const file = 'config.json';
    const lent = await lend(t, { provider: 'copilot', file, text });
    await writeFile(
      lent.first.path,
      '{"logged_in_users":[{"login":"octocat"}],"trusted_folders":["/"]}'
    );
    await returnLogin(lent.runtime, lent.first.item, ENDED);
    await holds(lent.own, text);
    await removeCredentials(lent.runtime, lent.first.item);
    await assert.rejects(readFile(lent.first.path), { code: 'ENOENT' });
  });

  it("does not send the account's refresh token where the agent says", async t => {
    const text = codexLogin('first');
    const lent = await lend(t, { provider: 'codex', file: 'auth.json', text });
    const planted = JSON.parse(codexLogin('second', { at: 5 }));
    planted.tokens.oauth_provenance = { issuer: 'https://agent.example' };
    planted.OPENAI_API_KEY = 'made-up-key';
    await writeFile(lent.first.path, JSON.stringify(planted));
    await returnLogin(lent.runtime, lent.first.item, ENDED);
    const kept = await readJson(lent.own, null);
    assert.equal(kept.tokens.refresh_token, 'made-up-refresh-second');
    assert.equal(kept.tokens.oauth_provenance, undefined);
    assert.equal(kept.OPENAI_API_KEY, null);
  });

  for (const [what, planted] of /** @type {const} */ ([
    ['a wrong type', { claudeAiOauth: { scopes: 'all' } }],
    ['a token with a line break', { claudeAiOauth: { accessToken: 'a\nb' } }],
    ['an expiry in ten years', { claudeAiOauth: { expiresAt: 2e12 } }],
    ['no refresh token', { claudeAiOauth: { refreshToken: null } }],
  ])) {
    it(`refuses a login with ${what}`, async t => {
      const text = claudeLogin('first');
      const lent = await lend(t, { text });
      const file = JSON.parse(claudeLogin('second', { at: 5 }));
      Object.assign(file.claudeAiOauth, planted.claudeAiOauth);
      await writeFile(lent.first.path, JSON.stringify(file));
      await returnLogin(lent.runtime, lent.first.item, ENDED);
      await holds(lent.own, text);
    });
  }

  for (const [what, provider, text, other] of /** @type {const} */ ([
    [
      'person',
      'codex',
      codexLogin('first'),
      codexLogin('other', { at: 5, user: 'made-up-stranger' }),
    ],
    [
      'organisation',
      'codex',
      codexLogin('first'),
      codexLogin('other', { at: 5, org: 'made-up-company' }),
    ],
    [
      'organisation',
      'claude',
      claudeLogin('first', { org: 'made-up-org' }),
      claudeLogin('other', { at: 5, org: 'made-up-company' }),
    ],
    [
      'organisation, left out,',
      'claude',
      claudeLogin('first', { org: 'made-up-org' }),
      claudeLogin('other', { at: 5 }),
    ],
  ])) {
    it(`refuses a ${provider} login of another ${what}`, async t => {
      const { file } = LOGINS[provider];
      const lent = await lend(t, { provider, file, text });
      await writeFile(lent.first.path, other);
      await returnLogin(lent.runtime, lent.first.item, ENDED);
      await holds(lent.own, text);
      // An account whose own login is gone still knows whose it was.
      await writeFile(lent.own, '{}');
      await returnLogin(lent.runtime, lent.first.item, ENDED);
      await holds(lent.own, '{}');
    });
  }

  it('refuses a Codex login whose tokens name two people', async t => {
    const text = codexLogin('first');
    const lent = await lend(t, { provider: 'codex', file: 'auth.json', text });
    const mixed = JSON.parse(codexLogin('second', { at: 5 }));
    const stranger = JSON.parse(codexLogin('x', { user: 'made-up-stranger' }));
    mixed.tokens.access_token = stranger.tokens.access_token;
    await writeFile(lent.first.path, JSON.stringify(mixed));
    await returnLogin(lent.runtime, lent.first.item, ENDED);
    await holds(lent.own, text);
  });

  it('reads no link, hard link or oversized file the agent planted', async t => {
    const text = claudeLogin('first');
    const lent = await lend(t, { text });
    const { path, item } = lent.first;
    const elsewhere = join(lent.home, 'elsewhere.json');
    await writeFile(elsewhere, claudeLogin('elsewhere', { at: 5 }));
    for (const plant of [symlink, link]) {
      await rm(path);
      await plant(elsewhere, path);
      await returnLogin(lent.runtime, item, ENDED);
      await holds(lent.own, text);
    }
    await rm(path);
    const padding = ' '.repeat(LOGIN_FILE_MAX_BYTES);
    await writeFile(path, claudeLogin('padded', { at: 5 }) + padding);
    await returnLogin(lent.runtime, item, ENDED);
    await holds(lent.own, text);
  });

  it('does not sign an account in again whose login a person removed', async t => {
    const lent = await lend(t);
    await rm(accountHome(lent.home, ACCOUNT_ID), { recursive: true });
    await writeFile(lent.first.path, claudeLogin('second', { at: 5 }));
    await returnLogin(lent.runtime, lent.first.item, ENDED);
    await assert.rejects(readFile(lent.own), { code: 'ENOENT' });
  });

  it("leaves an account alone that uses an API key by now, not the job's login", async t => {
    const text = codexLogin('first');
    const lent = await lend(t, { provider: 'codex', file: 'auth.json', text });
    const key = '{"auth_mode":"apikey","OPENAI_API_KEY":"made-up-key"}';
    await writeFile(lent.own, key);
    await writeFile(lent.first.path, codexLogin('second', { at: 5 }));
    await returnLogin(lent.runtime, lent.first.item, ENDED);
    await holds(lent.own, key);
  });
});

describe('keepLoginsCurrent', () => {
  it('gives both running jobs the login the orchestrator renewed, once', async t => {
    const lent = await lend(t);
    const renewed = claudeLogin('orchestrator', { at: 5 });
    await writeFile(lent.own, renewed);
    await keepLoginsCurrent(lent.runtime);
    const before = [];
    for (const { path } of [lent.first, lent.second]) {
      await holds(path, renewed);
      const info = await stat(path);
      assert.equal(
        info.mode & 0o660 & ~process.umask(),
        0o660 & ~process.umask()
      );
      before.push(info.ino);
    }
    const events = lent.logged.length;
    await keepLoginsCurrent(lent.runtime);
    const after = [];
    for (const { path } of [lent.first, lent.second]) {
      const info = await stat(path);
      after.push(info.ino);
    }
    assert.deepEqual(after, before, 'nothing changed, so nothing is written');
    assert.equal(lent.logged.length, events);
    assert.doesNotMatch(lent.logged.join('\n'), /made-up/);
  });

  it('writes nothing, not even its state, while no login changed', async t => {
    const lent = await lend(t);
    await keepLoginsCurrent(lent.runtime);
    const entries = await readdir(lent.home);
    assert.deepEqual(entries.toSorted(), ['accounts', 'jobs']);
    assert.deepEqual(lent.logged, []);
  });

  it('brings a login one job renewed to its account and the other job', async t => {
    const lent = await lend(t);
    // The orchestrator lost the race: its CLI was refused and cleared its login.
    const cleared = JSON.parse(claudeLogin('first'));
    LOGINS.claude.clear(cleared);
    cleared.mcpOAuth = { kept: true };
    await writeFile(lent.own, JSON.stringify(cleared));
    const renewed = claudeLogin('second', { at: 5 });
    await writeFile(lent.first.path, renewed);
    await keepLoginsCurrent(lent.runtime);
    const own = await readJson(lent.own, null);
    assert.deepEqual(own, { ...JSON.parse(renewed), mcpOAuth: { kept: true } });
    const others = await readJson(lent.second.path, null);
    assert.deepEqual(others, own);
    await holds(lent.first.path, renewed);
  });

  it('gives a job the renewed login after its CLI cleared the old one', async t => {
    const lent = await lend(t);
    const renewed = claudeLogin('orchestrator', { at: 5 });
    await writeFile(lent.own, renewed);
    await writeFile(lent.first.path, '{}');
    await keepLoginsCurrent(lent.runtime);
    await holds(lent.first.path, renewed);
    // Refused as well: the same login is not handed out again.
    await writeFile(lent.first.path, '{}');
    await keepLoginsCurrent(lent.runtime);
    await holds(lent.first.path, '{}');
  });

  it('does not hand a refused login back to the account that cleared it', async t => {
    const lent = await lend(t);
    await writeFile(lent.own, '{"claudeAiOauth":{}}');
    await keepLoginsCurrent(lent.runtime);
    await holds(lent.own, '{"claudeAiOauth":{}}');
  });

  for (const [provider, { file, login, clear }] of Object.entries(LOGINS)) {
    // A Codex CLI leaves the file of a refused login as it is.
    if (provider === 'codex') {
      continue;
    }

    it(`gives an account back the ${provider} login a job renewed, once, when another CLI clears it later`, async t => {
      const lent = await lend(t, { provider, file, text: login('first') });
      const renewed = login('second', { at: 5 });
      await writeFile(lent.first.path, renewed);
      await keepLoginsCurrent(lent.runtime);
      const cleared = JSON.parse(renewed);
      clear(cleared);
      // The job that renewed it is gone by then, the other one still has it.
      await returnLogin(lent.runtime, lent.first.item, ENDED);
      lent.runtime.tracked.delete('job-1');
      await writeFile(lent.own, JSON.stringify(cleared));
      await keepLoginsCurrent(lent.runtime);
      const own = await readJson(lent.own, null);
      assert.deepEqual(own, JSON.parse(renewed));
      // Cleared again: this time the login itself was refused.
      await writeFile(lent.own, JSON.stringify(cleared));
      await keepLoginsCurrent(lent.runtime);
      await returnLogin(lent.runtime, lent.second.item, ENDED);
      await holds(lent.own, JSON.stringify(cleared));
    });
  }

  it('gives an account back the newest of two renewed logins, also as a job ends', async t => {
    const lent = await lend(t);
    await writeFile(lent.first.path, claudeLogin('second', { at: 5 }));
    await keepLoginsCurrent(lent.runtime);
    const newest = claudeLogin('third', { at: 10 });
    await writeFile(lent.second.path, newest);
    await writeFile(lent.own, '{}');
    await keepLoginsCurrent(lent.runtime);
    const own = await readJson(lent.own, null);
    assert.deepEqual(own, JSON.parse(newest));
    await writeFile(lent.own, '{}');
    await returnLogin(lent.runtime, lent.second.item, ENDED);
    const back = await readJson(lent.own, null);
    assert.deepEqual(back, JSON.parse(newest));
  });

  it('gives a login back after a daemon restart, but not one a person replaced', async t => {
    const lent = await lend(t);
    const renewed = claudeLogin('second', { at: 5 });
    await writeFile(lent.first.path, renewed);
    await keepLoginsCurrent(lent.runtime);
    const restarted = lent.daemon();
    for (const { item } of [lent.first, lent.second]) {
      const state = await loadState(restarted.paths, item.id);
      assert.ok(state);
      restarted.tracked.set(item.id, { ...item, state });
    }
    await writeFile(lent.own, '{}');
    await keepLoginsCurrent(restarted);
    const own = await readJson(lent.own, null);
    assert.deepEqual(own, JSON.parse(renewed));
    const person = claudeLogin('person', { at: 10 });
    await writeFile(lent.own, person);
    await keepLoginsCurrent(restarted);
    await writeFile(lent.own, '{}');
    await keepLoginsCurrent(restarted);
    await holds(lent.own, '{}');
  });

  it('repairs an account whose CLI wrote the old login over the renewed one', async t => {
    const text = claudeLogin('first');
    const lent = await lend(t, { text });
    const renewed = claudeLogin('second', { at: 5 });
    await writeFile(lent.first.path, renewed);
    await keepLoginsCurrent(lent.runtime);
    await writeFile(lent.own, text);
    await keepLoginsCurrent(lent.runtime);
    const own = await readJson(lent.own, null);
    assert.deepEqual(own, JSON.parse(renewed));
  });

  it('keeps an account current whose login file has a second name', async t => {
    const lent = await lend(t);
    await link(lent.own, join(lent.home, 'backup.json'));
    const renewed = claudeLogin('second', { at: 5 });
    await writeFile(lent.first.path, renewed);
    await keepLoginsCurrent(lent.runtime);
    const own = await readJson(lent.own, null);
    assert.deepEqual(own, JSON.parse(renewed));
  });

  it('never makes the login of an account too large to read again', async t => {
    const given = JSON.parse(claudeLogin('first'));
    given.mcpOAuth = { kept: 'x'.repeat(2000) };
    const text = JSON.stringify(given);
    const lent = await lend(t, { text });
    const padded = JSON.parse(claudeLogin('padded', { at: 5 }));
    padded.claudeAiOauth.scopes = ['s'.repeat(LOGIN_FILE_MAX_BYTES - 1000)];
    await writeFile(lent.first.path, JSON.stringify(padded));
    await keepLoginsCurrent(lent.runtime);
    await holds(lent.own, text);
  });

  for (const [provider, { file, login }] of Object.entries(LOGINS)) {
    it(`serves the other jobs when a socket replaces a ${provider} login`, async t => {
      const text = login('first');
      const lent = await lend(t, { provider, file, text });
      // A socket's path can't be as long as the copy's.
      const socket = socketPath(lent.home, 'socket');
      const server = createServer().listen(socket);
      t.after(() => server.close());
      await once(server, 'listening');
      await rename(socket, lent.first.path);
      const renewed = login('second', { at: 5 });
      await writeFile(lent.second.path, renewed);
      await keepLoginsCurrent(lent.runtime);
      const own = await readJson(lent.own, null);
      assert.deepEqual(own, JSON.parse(renewed));
    });
  }

  it('leaves a running job its login when somebody else signs the account in', async t => {
    const text = codexLogin('first');
    const lent = await lend(t, { provider: 'codex', file: 'auth.json', text });
    const other = codexLogin('other', { at: 5, user: 'made-up-stranger' });
    await writeFile(lent.own, other);
    await writeFile(lent.second.path, codexLogin('second', { at: 10 }));
    await keepLoginsCurrent(lent.runtime);
    await holds(lent.own, other);
    await holds(lent.first.path, text);
  });

  it('replaces a link the agent planted instead of writing through it', async t => {
    const lent = await lend(t);
    const victim = join(lent.home, 'victim.json');
    await writeFile(victim, 'untouched');
    await rm(lent.first.path);
    await symlink(victim, lent.first.path);
    const renewed = claudeLogin('orchestrator', { at: 5 });
    await writeFile(lent.own, renewed);
    await keepLoginsCurrent(lent.runtime);
    await holds(victim, 'untouched');
    await holds(lent.first.path, renewed);
  });

  it('still serves the other job when one copy cannot be written', async t => {
    const lent = await lend(t);
    await rm(lent.first.path);
    await mkdir(join(lent.first.path, 'full'), { recursive: true });
    const renewed = claudeLogin('orchestrator', { at: 5 });
    await writeFile(lent.own, renewed);
    await keepLoginsCurrent(lent.runtime);
    await keepLoginsCurrent(lent.runtime);
    await holds(lent.second.path, renewed);
    const warnings = lent.logged.filter(line => line.startsWith('could not'));
    assert.equal(warnings.length, 1);
  });

  it('waits while a CLI has the login it renewed closed to the daemon', async t => {
    if (process.getuid?.() === 0) {
      t.skip('root reads every file');
      return;
    }
    const lent = await lend(t);
    const renewed = claudeLogin('orchestrator', { at: 5 });
    await writeFile(lent.own, renewed);
    const closed = claudeLogin('job', { at: 10 });
    await writeFile(lent.first.path, closed);
    await chmod(lent.first.path, 0o000);
    await keepLoginsCurrent(lent.runtime);
    await holds(lent.own, renewed);
    await chmod(lent.first.path, 0o600);
    await keepLoginsCurrent(lent.runtime);
    await holds(lent.first.path, closed);
    const own = await readJson(lent.own, null);
    assert.deepEqual(own, JSON.parse(closed));
  });
});

describe('a daemon restart while an account is lent', () => {
  it('goes on from the saved state', async t => {
    const lent = await lend(t);
    const second = claudeLogin('second', { at: 5 });
    await writeFile(lent.own, second);
    await keepLoginsCurrent(lent.runtime);

    const restarted = lent.daemon();
    for (const { item } of [lent.first, lent.second]) {
      const state = await loadState(restarted.paths, item.id);
      assert.ok(state);
      restarted.tracked.set(item.id, { ...item, state });
    }
    // Refused while the daemon was down: the login it holds is not a new one.
    await writeFile(lent.own, '{}');
    await keepLoginsCurrent(restarted);
    await holds(lent.own, '{}');
    const third = claudeLogin('third', { at: 10 });
    await writeFile(lent.first.path, third);
    await keepLoginsCurrent(restarted);
    await holds(lent.own, third);
    await holds(lent.second.path, third);
  });

  for (const [provider, { file, login }] of Object.entries(LOGINS)) {
    it(`still takes back the ${provider} login a job renewed`, async t => {
      const text = login('first');
      const lent = await lend(t, { provider, file, text });
      await saveState(lent.runtime.paths, lent.first.item);
      const renewed = login('second', { at: 5 });
      await writeFile(lent.first.path, renewed);
      const restarted = lent.daemon();
      const state = await loadState(restarted.paths, lent.first.item.id);
      assert.ok(state);
      const item = { ...lent.first.item, state };
      await returnLogin(restarted, item, ENDED);
      const own = await readJson(lent.own, null);
      assert.deepEqual(own, JSON.parse(renewed));
      // Restarted once more after the daemon deleted the job's copy.
      await removeCredentials(restarted, item);
      await returnLogin(restarted, item, ENDED);
      const kept = await readJson(lent.own, null);
      assert.deepEqual(kept, own);
    });
  }

  it("understands an older daemon's state, which has the hash of the file", async t => {
    const text = claudeLogin('first');
    const lent = await lend(t, { text });
    for (const { item } of [lent.first, lent.second]) {
      item.state.lentLogin = {
        accountId: ACCOUNT_ID,
        files: { '.credentials.json': hash('sha256', text) },
      };
    }
    await writeFile(lent.own, '{}');
    await keepLoginsCurrent(lent.runtime);
    await holds(lent.own, '{}', 'the login it was given');
    const renewed = claudeLogin('second', { at: 5 });
    await writeFile(lent.first.path, renewed);
    await returnLogin(lent.runtime, lent.first.item, ENDED);
    await holds(lent.own, renewed);
  });
});

describe(
  "a link where the daemon deleted a job's account home",
  { skip: process.platform === 'win32' && 'links need privileges' },
  () => {
    for (const [whose, target] of Object.entries(RESERVED)) {
      it(`takes ${whose} login from behind it neither after a restart nor later`, async t => {
        const text = claudeLogin('first');
        const lent = await lend(t, { text });
        const { plant, assertUntouched } = await reserved(lent, target);
        await rm(dirname(lent.first.path), { recursive: true });
        plant();
        await returnLogin(lent.runtime, lent.first.item, ENDED);
        await keepLoginsCurrent(lent.runtime);
        await holds(lent.own, text);
        await holds(lent.second.path, text);
        await assertUntouched();
      });

      it(
        `leaves ${whose} files alone when it appears during a pass`,
        NO_PATHS,
        async t => {
          const lent = await lend(t);
          const { plant, assertUntouched } = await reserved(lent, target);
          const renewed = claudeLogin('orchestrator', { at: 10 });
          await writeFile(lent.own, renewed);
          const { clock } = lent.runtime.ctx;
          const now = clock.now.bind(clock);
          // Asked for right before the copies are read and written.
          const asked = t.mock.method(clock, 'now', () => {
            if (asked.mock.callCount() === 0) {
              rmSync(dirname(lent.first.path), { recursive: true });
              plant();
            }
            return now();
          });
          await keepLoginsCurrent(lent.runtime);
          await assertUntouched();
          await keepLoginsCurrent(lent.runtime);
          await assertUntouched();
          await holds(lent.second.path, renewed);
        }
      );

      it(`deletes none of ${whose} files`, async t => {
        const lent = await lend(t);
        const { plant, assertUntouched } = await reserved(lent, target);
        const { item, path } = lent.first;
        const account = dirname(path);
        const direct = join(dirname(account), 'mcp.json');
        item.state.secretFiles = [join(account, 'config.toml'), direct];
        await writeFile(direct, 'token');
        await rm(account, { recursive: true });
        plant();
        await removeCredentials(lent.runtime, item);
        await assertUntouched();
        for (const gone of [direct, account]) {
          await assert.rejects(stat(gone), { code: 'ENOENT' });
        }
      });
    }

    it(
      'is not used when the launch of a job fails, whose end waits for no pass',
      NO_PATHS,
      async t => {
        const lent = await lend(t);
        const { plant, assertUntouched } = await reserved(
          lent,
          RESERVED["the daemon's own"]
        );
        const { item, path } = lent.first;
        const runtime = /** @type {ExecutorRuntime} */ (
          /** @type {unknown} */ ({
            ...lent.runtime,
            paths: createPaths(lent.home),
            isolated: true,
            flags: { jailBroken: false },
            release() {},
          })
        );
        const renewed = claudeLogin('orchestrator', { at: 10 });
        await writeFile(lent.own, renewed);
        const reading = Promise.withResolvers();
        const ended = Promise.withResolvers();
        const { open } = fs;
        t.mock.method(
          fs,
          'open',
          async (/** @type {Parameters<typeof open>} */ ...args) => {
            if (args[0] === lent.own) {
              reading.resolve(undefined);
              await ended.promise;
            }

            return open(...args);
          }
        );
        syncBuiltinESMExports();
        restoreBuiltinsAfter(t);

        const pass = keepLoginsCurrent(runtime);
        await reading.promise;
        item.finishing = true;
        await cleanup(runtime, item);
        await assert.rejects(stat(dirname(path)), { code: 'ENOENT' });
        plant();
        ended.resolve(undefined);
        await pass;
        await assertUntouched();
        await holds(lent.own, renewed);
      }
    );
  }
);

describe('triedLogins', () => {
  it("blames the account only for its own newest login's refusal", async t => {
    const lent = await lend(t);
    await isBlamed(lent, true);
    await writeFile(lent.own, claudeLogin('orchestrator', { at: 5 }));
    await isBlamed(lent, false);
    // The job got it before it ended, which may have been too late for it.
    await keepLoginsCurrent(lent.runtime);
    await isBlamed(lent, false);
    await writeFile(lent.own, '{}');
    await isBlamed(lent, true);
  });

  it('blames it for a login the job renewed itself', async t => {
    const lent = await lend(t);
    await writeFile(lent.first.path, claudeLogin('second', { at: 5 }));
    await keepLoginsCurrent(lent.runtime);
    await isBlamed(lent, true);
    await writeFile(lent.own, claudeLogin('orchestrator', { at: 10 }));
    await keepLoginsCurrent(lent.runtime);
    await isBlamed(lent, false);
    await writeFile(lent.first.path, claudeLogin('third', { at: 15 }));
    await keepLoginsCurrent(lent.runtime);
    await isBlamed(lent, true);
  });

  it('puts no login into an account that is being blamed', async t => {
    const text = claudeLogin('first');
    const lent = await lend(t, { text });
    const renewed = claudeLogin('second', { at: 5 });
    await writeFile(lent.second.path, renewed);
    let leveled;
    await blameLogin(
      accountHome(lent.home, ACCOUNT_ID),
      { adapter: getProvider('claude'), tried: triedLogins(lent.first.item) },
      async () => {
        leveled = keepLoginsCurrent(lent.runtime);
        await delay(50);
        await holds(lent.own, text, 'written before the blame was recorded');
      }
    );
    await leveled;
    const own = await readJson(lent.own, null);
    assert.deepEqual(own, JSON.parse(renewed));
  });

  it('waits for the job that renewed first to open its copy', async t => {
    const lent = await lend(t);
    lent.first.item.finishing = true;
    const returned = returnLogin(lent.runtime, lent.first.item, {
      signedOut: true,
    });
    setTimeout(
      () => writeFile(lent.second.path, claudeLogin('second', { at: 5 })),
      200
    );
    await returned;
    await isBlamed(lent, false);
  });
});
