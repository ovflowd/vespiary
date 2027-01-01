import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { testAccount } from '#git/checks.mjs';
import { cliLoginFlow } from '#git/cli-flows.mjs';
import {
  cliLoginDir,
  readCliToken,
  startCliLogin,
  sweepCliLogins,
} from '#git/cli-login.mjs';
import { checkCliLogin } from '#git/cli-sessions.mjs';
import { refreshCliAccounts } from '#git/cli-tokens.mjs';
import { needsCredential } from '#git/credential-wait.mjs';
import { apiCredential, httpsToken, signInExpiry } from '#git/credentials.mjs';
import { createDeviceFlows } from '#git/device.mjs';
import { doctorChecks } from '#git/doctor.mjs';
import { accountInput } from '#git/inputs.mjs';
import { jobTools } from '#git/job-tools.mjs';
import { readLoginOutput } from '#providers/login-output.mjs';
import { createTestServices } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { HostDeps } from '#git/types.d.ts' */

const FAKE_CLI = fileURLToPath(import.meta.resolve('#test/fake-git-cli.mjs'));
const NOW = Date.parse('2026-12-18T12:00:00Z');

/**
 * A VESPIARY_HOME whose fake gh and glab behave as told.
 *
 * @param {Record<string, unknown>} [behaviour] - fake-git-cli.json
 * @returns {Promise<string>} The home
 */
const makeHome = async (behaviour = {}) => {
  const home = await mkdtemp(join(tmpdir(), 'vespiary-git-cli-'));
  await mkdir(join(home, 'git'), { recursive: true });
  await writeFile(
    join(home, 'git', 'fake-git-cli.json'),
    JSON.stringify(behaviour)
  );

  return home;
};

/**
 * Changes how the fake CLIs behave.
 *
 * @param {string} home - The home
 * @param {Record<string, unknown>} behaviour - fake-git-cli.json
 * @returns {Promise<void>}
 */
const behave = async (home, behaviour) => {
  await writeFile(
    join(home, 'git', 'fake-git-cli.json'),
    JSON.stringify(behaviour)
  );
};

/**
 * The sign-in directories in a home.
 *
 * @param {string} home - The home
 * @returns {Promise<string[]>} Their names
 */
const logins = async home => {
  try {
    const names = await readdir(join(home, 'git', 'cli-logins'));

    return names;
  } catch {
    return [];
  }
};

/**
 * Device flows whose gh and glab are the fake.
 *
 * @param {any} services - The services
 * @param {string} home - VESPIARY_HOME
 * @param {string} [nodeId] - Member holding the login
 * @returns {ReturnType<typeof createDeviceFlows>} The flows
 */
const flows = (services, home, nodeId = 'alpha') =>
  createDeviceFlows({
    services,
    host: {
      fetch: async () =>
        Response.json({
          login: 'alice',
          resource_owner_id: 1,
          expires_in: 7200,
        }),
      now: () => NOW,
      home,
      nodeId,
      gh: FAKE_CLI,
      glab: FAKE_CLI,
    },
    log: { warn() {} },
    cliCodeWaitMs: 5000,
  });

/**
 * Polls a sign-in until it stops waiting.
 *
 * @param {ReturnType<typeof createDeviceFlows>} devices - The flows
 * @param {string} id - The session
 * @returns {Promise<any>} The final view
 */
const settle = async (devices, id) => {
  let view;
  await waitUntil(
    async () => {
      view = await devices.pollNow(id, 'admin');
      return view.state !== 'waiting';
    },
    { what: 'the sign-in to end', intervalMs: 50 }
  );

  return view;
};

/**
 * Waits until a sign-in directory is gone: cleanup runs after the session
 * ends.
 *
 * @param {string} home - The home
 */
const cleaned = async home => {
  await waitUntil(
    async () => {
      const left = await logins(home);
      return left.length === 0;
    },
    { what: 'sign-in directory cleanup' }
  );
};

/**
 * What a `cli` account keeps in its secret.
 *
 * @param {any} services - The services
 * @param {any} account - The account
 * @returns {Promise<any>} The parsed secret
 */
const secretOf = async (services, account) => {
  const value = await services.secrets.resolve(account.secretRef);

  return JSON.parse(String(value));
};

describe('git sign-in with gh or glab', () => {
  it('runs gh in a login of its own, shows its code and stores a cli account', async () => {
    await using t = await createTestServices();
    const home = await makeHome({ token: 'gho_first_token' });
    const devices = flows(t.services, home);

    try {
      const start = await devices.start('admin', {
        label: 'me',
        host: 'github.com',
        hostType: 'github',
        method: 'cli',
        isDefault: true,
      });
      assert.equal(start.state, 'waiting');
      assert.equal(start.method, 'cli');
      assert.equal(start.userCode, 'DC28-BD97');
      assert.equal(start.verificationUri, 'https://github.com/login/device');
      assert.deepEqual(devices.link(start.id, 'admin'), {
        url: 'https://github.com/login/device',
        hosts: ['github.com'],
        exact: true,
      });
      await assert.rejects(() => devices.pollNow(start.id, 'someone else'), {
        code: 'E_NOT_FOUND',
      });

      const done = await settle(devices, start.id);
      assert.equal(done.state, 'done', done.detail);
      assert.equal(done.userCode, null);

      const account = await t.services.git.getAccount('me');
      assert.equal(account.method, 'cli');
      assert.equal(account.isDefault, true);
      assert.equal(account.clientId, null);
      const secret = await secretOf(t.services, account);
      assert.equal(secret.cli, 'gh');
      assert.equal(secret.accessToken, 'gho_first_token');

      const dir = cliLoginDir(home, secret.dir);
      const info = await stat(dir);
      assert.equal(info.mode & 0o777, 0o700);
      const text = await readFile(join(dir, 'env.json'), 'utf8');
      const seen = JSON.parse(text);
      assert.equal(seen.HOME, dir);
      assert.equal(seen.XDG_RUNTIME_DIR, dir);
      assert.equal(seen.GH_CONFIG_DIR, join(dir, 'gh'));
      assert.equal(seen.GIT_CONFIG_GLOBAL, join(dir, '.gitconfig'));
      assert.equal(seen.DBUS_SESSION_BUS_ADDRESS, `unix:path=${dir}/no-bus`);
      assert.equal(seen.BROWSER, 'true');
      assert.deepEqual(seen.args, [
        'auth',
        'login',
        '--hostname',
        'github.com',
        '--web',
        '--git-protocol',
        'https',
        '--insecure-storage',
        '--skip-ssh-key',
      ]);
    } finally {
      devices.stop();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('reads the token gh holds now, and keeps the last test', async () => {
    await using t = await createTestServices();
    const home = await makeHome({ token: 'gho_first_token' });
    const devices = flows(t.services, home);

    try {
      const start = await devices.start('admin', {
        label: 'me',
        host: 'github.com',
        hostType: 'github',
        method: 'cli',
      });
      await settle(devices, start.id);
      const account = await t.services.git.getAccount('me');
      const check = { status: 'ok', at: NOW, detail: 'fine' };
      await t.services.git.recordAccountCheck(account.id, {
        check: /** @type {any} */ (check),
      });
      const secret = await secretOf(t.services, account);
      await writeFile(
        join(cliLoginDir(home, secret.dir), 'gh', 'token'),
        'gho_refreshed_token'
      );
      const deps = {
        services: t.services,
        host: {
          fetch: async () => Response.json({ login: 'alice' }),
          now: () => NOW,
          home,
          nodeId: 'alpha',
          gh: FAKE_CLI,
        },
      };

      const { token } = await apiCredential(deps, account);
      assert.equal(token, 'gho_refreshed_token');
      const fresh = await httpsToken(deps, account);
      assert.equal(fresh.token, 'gho_refreshed_token');
      const after = await t.services.git.getAccount('me');
      assert.deepEqual(after.lastCheck, check);
      const kept = await secretOf(t.services, after);
      assert.equal(kept.accessToken, 'gho_refreshed_token');

      const elsewhere = await httpsToken(
        { services: t.services, host: { fetch, now: () => NOW } },
        after
      );
      assert.equal(elsewhere.token, 'gho_refreshed_token');
    } finally {
      devices.stop();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('signs in with glab and reads its token through its credential helper', async () => {
    await using t = await createTestServices();
    const home = await makeHome({ token: 'glpat-oauth-token' });
    const devices = flows(t.services, home);

    try {
      const start = await devices.start('admin', {
        label: 'lab',
        host: 'gitlab.com',
        hostType: 'gitlab',
        method: 'cli',
      });
      assert.equal(start.userCode, 'WVKTRKYN');
      assert.equal(start.verificationUri, 'https://gitlab.com/oauth/device');
      const done = await settle(devices, start.id);
      assert.equal(done.state, 'done', done.detail);

      const account = await t.services.git.getAccount('lab');
      const secret = await secretOf(t.services, account);
      assert.equal(secret.cli, 'glab');
      assert.equal(secret.accessToken, 'glpat-oauth-token');
      await writeFile(
        join(cliLoginDir(home, secret.dir), 'glab', 'token'),
        'glpat-changed'
      );
      const fresh = await httpsToken(
        {
          services: t.services,
          host: {
            home,
            nodeId: 'alpha',
            now: () => NOW,
            fetch: async () =>
              Response.json({ resource_owner_id: 1, expires_in_seconds: 90 }),
            glab: FAKE_CLI,
          },
        },
        account
      );
      assert.equal(fresh.token, 'glpat-changed');
      assert.equal(fresh.expiresAt, NOW + 90_000);
      const text = await readFile(
        join(cliLoginDir(home, secret.dir), 'env.json'),
        'utf8'
      );
      const seen = JSON.parse(text);
      assert.ok(seen.args.includes('--device'));
      assert.equal(
        seen.GLAB_CONFIG_DIR,
        join(cliLoginDir(home, secret.dir), 'glab')
      );
      assert.deepEqual(jobTools(account), {
        cli: null,
        reason:
          'lab is a GitLab sign-in, and no test has shown it has the api scope',
        fix: 'test',
      });
    } finally {
      devices.stop();
      await rm(home, { recursive: true, force: true });
    }
  });

  for (const field of ['expires_in', 'expires_in_seconds']) {
    it(`expires the shared glab token immediately when ${field} is zero`, async t => {
      await using db = await createTestServices();
      const { services } = db;
      const home = await makeHome({ token: 'glpat-oauth-token' });
      const devices = flows(services, home);
      t.after(async () => {
        devices.stop();
        await rm(home, { recursive: true, force: true });
      });
      const start = await devices.start('admin', {
        label: 'lab',
        host: 'gitlab.com',
        hostType: 'gitlab',
        method: 'cli',
      });
      const done = await settle(devices, start.id);
      assert.equal(done.state, 'done', done.detail);
      const account = await services.git.getAccount('lab');
      const host = {
        home,
        nodeId: 'alpha',
        now: () => NOW,
        glab: FAKE_CLI,
        fetch: async () => Response.json({ resource_owner_id: 1, [field]: 0 }),
      };
      await assert.rejects(
        httpsToken({ services, host }, account),
        needsCredential
      );
      const current = await services.git.getAccount('lab');
      assert.equal(current.expiresAt, NOW);
      await assert.rejects(
        httpsToken({ services, host: { ...host, nodeId: 'beta' } }, current),
        needsCredential
      );
    });
  }

  it('shares a timed refresh until expiry and fences the old owner after a move', async () => {
    await using t = await createTestServices();
    const { services } = t;
    const home = await makeHome();
    const other = await makeHome({ token: 'gho_moved' });
    const alpha = flows(services, home);
    const beta = flows(services, other, 'beta');
    const input = /** @type {const} */ ({
      label: 'me',
      host: 'github.com',
      hostType: 'github',
      method: 'cli',
      isDefault: true,
    });
    let now = NOW;
    const host = {
      home,
      nodeId: 'alpha',
      gh: FAKE_CLI,
      now: () => now,
      fetch: async () =>
        Response.json(
          { login: 'me', permissions: { push: true } },
          {
            headers: {
              'github-authentication-token-expiration':
                '2026-12-18 13:15:00 UTC',
            },
          }
        ),
    };
    const owner = { services, host, home };
    const peer = {
      services,
      host: { ...host, home: other, nodeId: 'beta' },
      home: other,
    };
    try {
      await services.projects.create({
        name: 'web',
        sourceKind: 'git',
        source: 'https://github.com/acme/web',
      });
      const start = await alpha.start('admin', input);
      await settle(alpha, start.id);
      const account = await services.git.getAccount('me');
      const login = await secretOf(services, account);
      const file = join(cliLoginDir(home, login.dir), 'gh', 'token');
      await writeFile(file, 'gho_rotated');
      now += 30 * 60_000;
      await refreshCliAccounts(owner);
      const shared = await httpsToken(peer, account);
      assert.equal(shared.token, 'gho_rotated');
      assert.equal(shared.expiresAt, NOW + 75 * 60_000);
      const held = await services.git.getAccount('me');
      assert.equal(signInExpiry(held, now), null);
      assert.equal(
        signInExpiry(held, shared.expiresAt),
        shared.expiresAt,
        'a login that missed its renewals is dead'
      );
      const check = await testAccount(peer, 'me');
      assert.equal(check.status, 'ok', check.detail);
      assert.doesNotMatch(check.detail, /expires/);
      const doctor = await doctorChecks(services, now);
      assert.equal(
        doctor.find(item => item.id === 'git-account-me')?.status,
        'ok'
      );
      const refused = await testAccount(
        {
          ...peer,
          host: {
            ...peer.host,
            fetch: async () =>
              Response.json(
                { message: 'refused gho_rotated' },
                { status: 401 }
              ),
          },
        },
        'me'
      );
      assert.equal(refused.status, 'fail');
      assert.doesNotMatch(JSON.stringify(refused), /gho_rotated/);
      await rm(file);
      await assert.rejects(httpsToken(owner, account), /gh could not refresh/);
      const failed = await doctorChecks(services, now);
      assert.match(
        failed.find(item => item.id === 'git-account-me')?.detail ?? '',
        /gh could not refresh/
      );
      now = shared.expiresAt ?? 0;
      await assert.rejects(
        httpsToken(peer, account),
        /login lives on alpha, which hasn't refreshed it since 2026-12-18T12:30/
      );
      const old = await services.secrets.resolve(account.secretRef);
      const move = await beta.start('admin', input);
      await settle(beta, move.id);
      await assert.rejects(
        services.git.refreshCliSecret(account, String(old), {
          next: String(old),
          expiresAt: now,
        }),
        { code: 'E_CONFLICT' }
      );
      now = NOW;
      const moved = await httpsToken(owner, account);
      assert.equal(moved.token, 'gho_moved');
      const current = await secretOf(services, account);
      assert.equal(current.owner, 'beta');
    } finally {
      alpha.stop();
      beta.stop();
      await rm(home, { recursive: true, force: true });
      await rm(other, { recursive: true, force: true });
    }
  });

  it('signs the same label in again in a new login and removes the old one', async () => {
    await using t = await createTestServices();
    const home = await makeHome({ token: 'gho_first_token' });
    const devices = flows(t.services, home);
    const input = /** @type {const} */ ({
      label: 'me',
      host: 'github.com',
      hostType: 'github',
      method: 'cli',
    });

    try {
      const first = await devices.start('admin', input);
      await settle(devices, first.id);
      await assert.rejects(
        devices.start('admin', { ...input, host: 'another.example' }),
        { code: 'E_CONFLICT' }
      );
      const [old] = await logins(home);
      await behave(home, { token: 'gho_second_token' });
      const second = await devices.start('admin', input);
      const done = await settle(devices, second.id);
      assert.equal(done.state, 'done', done.detail);

      const accounts = await t.services.git.listAccounts();
      assert.equal(accounts.length, 1);
      const left = await logins(home);
      assert.equal(left.length, 1);
      assert.notEqual(left[0], old);
      const secret = await secretOf(t.services, accounts[0]);
      assert.equal(secret.accessToken, 'gho_second_token');
      await t.services.audit.prune(Number.MAX_SAFE_INTEGER);
      const history = await t.services.audit.list({ area: 'integrations' });
      assert.deepEqual(
        history.map(row => [row.action, row.target, row.via]),
        [
          ['git.account.update', accounts[0].id, 'cli-login'],
          ['git.account.create', accounts[0].id, 'cli-login'],
        ]
      );
      assert.doesNotMatch(JSON.stringify(history), /gho_/);
    } finally {
      devices.stop();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('fails, times out or is cancelled without leaving a login behind', async () => {
    await using t = await createTestServices();
    const home = await makeHome({ mode: 'fail' });
    const devices = flows(t.services, home);
    const input = /** @type {const} */ ({
      label: 'me',
      host: 'github.com',
      hostType: 'github',
      method: 'cli',
    });

    try {
      const failed = await devices.start('admin', input);
      const ended = await settle(devices, failed.id);
      assert.equal(ended.state, 'failed');
      assert.equal(
        ended.detail,
        'gh exited with code 1 before the sign-in finished'
      );
      await cleaned(home);

      await behave(home, { mode: 'hang' });
      const waiting = await devices.start('admin', input);
      assert.equal(devices.cancel(waiting.id, 'admin').state, 'cancelled');
      await cleaned(home);

      await behave(home, { mode: 'silent' });
      const slow = createDeviceFlows({
        services: t.services,
        host: {
          fetch: async () => Response.json({ login: 'alice' }),
          now: () => NOW,
          home,
          nodeId: 'alpha',
          gh: FAKE_CLI,
        },
        log: { warn() {} },
        cliCodeWaitMs: 300,
      });
      await assert.rejects(slow.start('admin', input), {
        code: 'E_UNAVAILABLE',
        message: 'gh showed no sign-in code in time',
      });
      await cleaned(home);

      const missing = createDeviceFlows({
        services: t.services,
        host: {
          fetch,
          now: () => NOW,
          home,
          gh: join(home, 'no-such-gh'),
        },
        log: { warn() {} },
      });
      await assert.rejects(missing.start('admin', input), {
        code: 'E_UNAVAILABLE',
        message: /gh isn't installed on .*vespiary install tools gh/,
      });
      await cleaned(home);
      const accounts = await t.services.git.listAccounts();
      assert.deepEqual(accounts, []);
    } finally {
      devices.stop();
      await rm(home, { recursive: true, force: true });
    }
  });

  for (const hostType of /** @type {const} */ (['github', 'gitlab'])) {
    it(`scrubs a ${hostType} CLI token when storing the sign-in fails`, async () => {
      await using t = await createTestServices();
      const token = 'opaqueLoginSecret';
      const home = await makeHome({ token });
      const devices = flows(
        {
          ...t.services,
          git: {
            ...t.services.git,
            createAccount: async () => {
              throw new Error(
                `could not save ${token} Authorization: Basic leaked`
              );
            },
          },
        },
        home
      );
      try {
        const started = await devices.start('admin', {
          label: 'me',
          host: `${hostType}.com`,
          hostType,
          method: 'cli',
        });
        const ended = await settle(devices, started.id);
        assert.equal(ended.state, 'failed');
        assert.match(ended.detail, /could not save/);
        assert.doesNotMatch(JSON.stringify(ended), /opaqueLoginSecret|leaked/);
      } finally {
        devices.stop();
        await rm(home, { recursive: true, force: true });
      }
    });
  }

  it('refuses a label that holds another kind of account', async () => {
    await using t = await createTestServices();
    const home = await makeHome();
    const devices = flows(t.services, home);
    await t.services.git.createAccount({
      label: 'me',
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: 'ghp_x',
    });

    try {
      await assert.rejects(
        devices.start('admin', {
          label: 'me',
          host: 'github.com',
          hostType: 'github',
          method: 'cli',
        }),
        { code: 'E_CONFLICT' }
      );
      const made = await logins(home);
      assert.deepEqual(made, []);
    } finally {
      devices.stop();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('pins git verification links to the configured host and port', () => {
    const flow = cliLoginFlow('gitlab', 'lab.example:8443');
    const output = readLoginOutput(
      flow,
      'https://lab.example:8443/device https://other.lab.example/device https://lab.example:1234/device'
    );
    assert.equal(output.url, 'https://lab.example:8443/device');
  });

  it('passes glab the API host and a client id for self-managed GitLab', async () => {
    await using t = await createTestServices();
    const home = await makeHome({ token: 'glab-oauth-token' });
    const devices = flows(t.services, home);

    try {
      await assert.rejects(
        devices.start('admin', {
          label: 'me',
          host: 'github.com',
          hostType: 'github',
          method: 'cli',
          clientId: 'Iv1.abc',
        }),
        { code: 'E_INVALID', message: /gh signs in with its own app/ }
      );
      await assert.rejects(
        devices.start('admin', {
          label: 'invalid',
          host: 'gitlab.example.com',
          hostType: 'gitlab',
          method: 'cli',
          clientId: '--help',
        }),
        { code: 'E_INVALID' }
      );
      const start = await devices.start('admin', {
        label: 'lab',
        host: 'gitlab.example.com',
        hostType: 'gitlab',
        method: 'cli',
        apiUrl: 'https://api.gitlab.example.com:8443/api/v4',
        clientId: 'app-123',
      });
      assert.equal(
        start.verificationUri,
        'https://gitlab.example.com/oauth/device'
      );
      const done = await settle(devices, start.id);
      assert.equal(done.state, 'done', done.detail);

      const account = await t.services.git.getAccount('lab');
      const secret = await secretOf(t.services, account);
      const dir = cliLoginDir(home, secret.dir);
      const text = await readFile(join(dir, 'env.json'), 'utf8');
      const { args } = JSON.parse(text);
      assert.deepEqual(args.slice(0, 6), [
        'auth',
        'login',
        '--hostname',
        'gitlab.example.com',
        '--api-host',
        'api.gitlab.example.com:8443',
      ]);
      const clientId = await readFile(join(dir, 'glab', 'client_id'), 'utf8');
      assert.equal(
        clientId,
        'client_id app-123 --global --host gitlab.example.com'
      );
    } finally {
      devices.stop();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('stores nothing once the sign-in ended, and refuses a label taken meanwhile', async () => {
    await using t = await createTestServices();
    const home = await makeHome({ token: 'gho_late', approveMs: 0 });
    const host = { fetch, now: () => NOW, home, nodeId: 'alpha', gh: FAKE_CLI };
    const deps = { services: t.services, host };
    const input = /** @type {const} */ ({
      label: 'me',
      host: 'github.com',
      hostType: 'github',
      method: 'cli',
    });

    /**
     * Starts gh and waits until it has signed in.
     *
     * @returns {Promise<any>} The run
     */
    const signedInRun = async () => {
      const { run } = await startCliLogin(host, input, { waitMs: 5000 });
      await waitUntil(() => run.terminal.exit(), { what: 'gh to exit' });

      return run;
    };

    const cancelled = await signedInRun();
    const list = t.services.git.listAccounts;
    let wanted = true;
    t.services.git.listAccounts = async () => {
      wanted = false;
      return list();
    };
    const owner = { key: 'admin', actor: 'admin' };
    const guard = { owner, wanted: () => wanted, claim: () => wanted };
    const pending = checkCliLogin(deps, input, cancelled, guard);
    const competing = await checkCliLogin(deps, input, cancelled, guard);
    assert.equal(competing.state, 'waiting');
    const outcome = await pending;
    t.services.git.listAccounts = list;
    assert.equal(wanted, false);
    assert.deepEqual(outcome, { state: 'waiting' });
    const none = await t.services.git.listAccounts();
    assert.deepEqual(none, []);

    const raced = await signedInRun();
    await t.services.git.createAccount({
      label: 'me',
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: 'ghp_x',
    });
    const refused = await checkCliLogin(deps, input, raced, {
      owner,
      wanted: () => true,
      claim: () => true,
    });
    assert.equal(refused.state, 'failed');
    const account = await t.services.git.getAccount('me');
    const kept = await t.services.secrets.resolve(account.secretRef);
    assert.equal(String(kept), 'ghp_x');
    await rm(home, { recursive: true, force: true });
  });

  it('refuses an app sign-in into a label of another kind', async () => {
    await using t = await createTestServices();
    const home = await makeHome();
    const devices = flows(t.services, home);
    await t.services.git.createAccount({
      label: 'mine',
      host: 'github.com',
      hostType: 'github',
      method: 'cli',
      secret: JSON.stringify({
        cli: 'gh',
        dir: 'b'.repeat(32),
        accessToken: 'gho_x',
      }),
    });

    try {
      await assert.rejects(
        devices.start('admin', {
          label: 'mine',
          host: 'github.com',
          hostType: 'github',
          method: 'oauth',
          clientId: 'Iv1.abc',
        }),
        { code: 'E_CONFLICT', message: /not a device sign-in/ }
      );
    } finally {
      devices.stop();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('keeps every login while a cli account cannot be read', async () => {
    await using t = await createTestServices();
    const home = await makeHome();
    await t.services.git.createAccount({
      label: 'broken',
      host: 'github.com',
      hostType: 'github',
      method: 'cli',
      secret: 'not json',
    });
    await mkdir(cliLoginDir(home, 'c'.repeat(32)), { recursive: true });

    try {
      const removed = await sweepCliLogins(t.services, home);
      assert.deepEqual(removed, []);
      const left = await logins(home);
      assert.deepEqual(left, ['c'.repeat(32)]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('removes the logins no account uses', async () => {
    await using t = await createTestServices();
    const home = await makeHome({ token: 'gho_kept' });
    const devices = flows(t.services, home);

    try {
      const start = await devices.start('admin', {
        label: 'me',
        host: 'github.com',
        hostType: 'github',
        method: 'cli',
      });
      await settle(devices, start.id);
      const [kept] = await logins(home);
      await mkdir(cliLoginDir(home, 'a'.repeat(32)));

      const removed = await sweepCliLogins(t.services, home);
      assert.deepEqual(removed, ['a'.repeat(32)]);
      const remaining = await logins(home);
      assert.deepEqual(remaining, [kept]);
    } finally {
      devices.stop();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('adds cli accounts only by signing in, and gives jobs no gh with them', async () => {
    await assert.rejects(
      accountInput(
        /** @type {any} */ ({}),
        {
          label: 'me',
          host: 'github.com',
          method: 'cli',
          secret: 'x',
        }
      ),
      { code: 'E_INVALID', message: /--cli-login/ }
    );
    const account = /** @type {any} */ ({
      label: 'me',
      host: 'github.com',
      hostType: 'github',
      method: 'cli',
      lastCheck: null,
    });
    assert.deepEqual(jobTools(account), {
      cli: null,
      reason: 'me is a gh sign-in, which would give jobs all of its access',
      fix: 'connect',
    });
  });
});

it('distinguishes broken Git CLI interpreters and helpers from missing tokens', async t => {
  const dir = await makeHome();
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const cli of /** @type {const} */ (['gh', 'glab'])) {
    const bin = join(dir, `${cli}-broken`);
    // Keep a write pending when the credential helper exits without reading.
    const host = cli === 'glab' ? 'x'.repeat(4 * 1024 * 1024) : 'example.com';
    const drain = 'if [ "$2" = git-credential ]; then cat >/dev/null; fi';
    for (const script of [
      '#!/nonexistent/interpreter\n',
      '#!/bin/sh\nexit 127\n',
      `#!/bin/sh\n${drain}\nexit 127\n`,
    ]) {
      await writeFile(bin, script, { mode: 0o755 });
      await assert.rejects(
        readCliToken({ cli, bin, dir, host }),
        /CLI failed to run/
      );
    }

    await writeFile(bin, `#!/bin/sh\n${drain}\nexit 1\n`);
    await assert.rejects(
      readCliToken({ cli, bin, dir, host: 'example.com' }),
      /has no token/
    );
  }
});

const signIn = /** @type {const} */ ({
  label: 'race',
  host: 'github.com',
  hostType: 'github',
  method: 'cli',
});

it('ends the code of a sign-in that only links after five minutes', async () => {
  await using t = await createTestServices();
  const home = await makeHome({ mode: 'hang' });
  const person = await t.services.people.create({ name: 'Lou' });
  let now = NOW;
  const devices = createDeviceFlows({
    services: t.services,
    log: { warn() {} },
    host: {
      fetch: async () => assert.fail('nobody entered the code'),
      now: () => now,
      home,
      gh: FAKE_CLI,
    },
    cliCodeWaitMs: 5000,
  });
  try {
    const started = await devices.start(
      { key: 'admin', actor: 'admin', personId: person.id },
      { ...signIn, link: true }
    );
    now += 4 * 60_000;
    const early = await devices.pollNow(started.id, 'admin');
    now += 60_000;
    const late = await devices.pollNow(started.id, 'admin');

    assert.equal(started.expiresAt, NOW + 5 * 60_000);
    assert.deepEqual([early.state, late.state], ['waiting', 'expired']);
    await cleaned(home);
  } finally {
    devices.stop();
    await rm(home, { recursive: true, force: true });
  }
});
for (const action of ['cancel', 'timeout', 'shutdown']) {
  it(`prevents a commit after ${action} during verification`, async () => {
    await using t = await createTestServices();
    const home = await makeHome();
    let now = NOW;
    let id = '';
    const devices = createDeviceFlows({
      services: t.services,
      log: { warn() {} },
      host: {
        home,
        gh: FAKE_CLI,
        now: () => now,
        fetch: async () => {
          if (action === 'cancel') {
            assert.equal(devices.cancel(id, 'admin').state, 'cancelled');
          }
          if (action === 'timeout') {
            now += 16 * 60000;
          }
          if (action === 'shutdown') {
            devices.stop();
          }
          return Response.json({ login: 'alice' });
        },
      },
    });
    try {
      ({ id } = await devices.start('admin', signIn));
      await settle(devices, id);
      const accounts = await t.services.git.listAccounts();
      assert.deepEqual(accounts, []);
      await cleaned(home);
    } finally {
      devices.stop();
      await rm(home, { recursive: true, force: true });
    }
  });
}

for (const existing of [false, true]) {
  it(`fences competing sign-ins with existing account = ${existing}`, async () => {
    await using t = await createTestServices();
    const home = await makeHome();
    const other = await makeHome();
    const first = flows(t.services, home);
    const second = flows(t.services, other, 'beta');
    try {
      if (existing) {
        const initial = await first.start('admin', signIn);
        await settle(first, initial.id);
      }
      const a = await first.start('admin', signIn);
      const b = await second.start('admin', signIn);
      const winner = await settle(first, a.id);
      assert.equal(winner.state, 'done');
      const loser = await settle(second, b.id);
      assert.equal(loser.state, 'failed');
      assert.match(loser.detail, /changed|already exists/);
      await cleaned(other);
      const account = await t.services.git.getAccount('race');
      const secret = await secretOf(t.services, account);
      assert.equal(secret.owner, 'alpha');
    } finally {
      first.stop();
      second.stop();
      await rm(home, { recursive: true, force: true });
      await rm(other, { recursive: true, force: true });
    }
  });
}

it('rechecks remaining lifetime after persisting a CLI refresh', async () => {
  await using t = await createTestServices();
  const home = await makeHome();
  const devices = flows(t.services, home);
  try {
    const start = await devices.start('admin', signIn);
    await settle(devices, start.id);
    const account = await t.services.git.getAccount(signIn.label);
    let now = NOW;
    const services = {
      ...t.services,
      git: {
        ...t.services.git,
        /** @type {typeof t.services.git.refreshCliSecret} */
        refreshCliSecret: async (...args) => {
          await t.services.git.refreshCliSecret(...args);
          now += 59 * 60_000;
        },
      },
    };
    const host = {
      home,
      nodeId: 'alpha',
      gh: FAKE_CLI,
      now: () => now,
      fetch: async () => Response.json({ login: 'alice' }),
    };
    await assert.rejects(
      httpsToken({ services, host }, account),
      /alpha.*since/
    );
  } finally {
    devices.stop();
    await rm(home, { recursive: true, force: true });
  }
});

it('rejects a stale refresh list after same-member sign-in changes the API', async () => {
  await using t = await createTestServices();
  const home = await makeHome({ token: 'gho_old_fake_token' });
  const devices = flows(t.services, home);
  const old = { ...signIn, apiUrl: 'https://old.invalid/api' };
  const replacement = { ...signIn, apiUrl: 'https://new.invalid/api' };
  /** @type {string[]} */
  const requests = [];
  /** @type {HostDeps} */
  const host = {
    home,
    nodeId: 'alpha',
    gh: FAKE_CLI,
    now: () => NOW,
    fetch: async (url, init) => {
      requests.push(`${url} ${init?.headers?.authorization}`);
      return Response.json({ login: 'alice' });
    },
  };
  try {
    const first = await devices.start('admin', old);
    const firstResult = await settle(devices, first.id);
    assert.equal(firstResult.state, 'done');
    await assert.rejects(
      t.services.git.updateAccount(old.label, { apiUrl: replacement.apiUrl }),
      /sign in again/
    );
    await assert.rejects(devices.start('admin', replacement), {
      code: 'E_CONFLICT',
    });
    const git = {
      ...t.services.git,
      listAllAccounts: async () => {
        const list = await t.services.git.listAllAccounts();
        assert.equal(list[0]?.apiUrl, old.apiUrl);
        // Simulate an endpoint migration while a refresh holds the old list.
        await t.store.run(
          'UPDATE git_accounts SET api_url = ? WHERE label = ?',
          [replacement.apiUrl, old.label]
        );
        await behave(home, { token: 'gho_new_fake_token' });
        const second = await devices.start('admin', replacement);
        const secondResult = await settle(devices, second.id);
        assert.equal(secondResult.state, 'done');
        return list;
      },
    };
    await refreshCliAccounts({ services: { ...t.services, git }, host });
    assert.deepEqual(requests, []);
    await refreshCliAccounts({ services: t.services, host });
    assert.deepEqual(requests, [
      'https://new.invalid/api/user Bearer gho_new_fake_token',
    ]);
  } finally {
    devices.stop();
    await rm(home, { recursive: true, force: true });
  }
});

it('stops account probes between requests when the same endpoint gets a new login', async () => {
  await using t = await createTestServices();
  const home = await makeHome();
  const devices = flows(t.services, home);
  const input = { ...signIn, isDefault: true };
  try {
    await t.services.projects.create({
      name: 'probe',
      sourceKind: 'git',
      source: 'https://github.com/acme/probe',
    });
    const first = await devices.start('admin', input);
    const firstResult = await settle(devices, first.id);
    assert.equal(firstResult.state, 'done');
    /** @type {string[]} */
    const requests = [];
    let replaced = false;
    const result = await testAccount(
      {
        services: t.services,
        home,
        host: {
          nodeId: 'beta',
          now: () => NOW,
          fetch: async url => {
            requests.push(url);
            const second = await devices.start('admin', input);
            const secondResult = await settle(devices, second.id);
            replaced = secondResult.state === 'done';
            return Response.json({ login: 'alice' });
          },
        },
      },
      input.label
    );
    assert.equal(replaced, true);
    assert.equal(result.status, 'fail');
    assert.deepEqual(requests, ['https://api.github.com/user']);
  } finally {
    devices.stop();
    await rm(home, { recursive: true, force: true });
  }
});

it('backs off after keyring, network, timeout, host and throttle errors without extending the snapshot', async t => {
  await using test = await createTestServices();
  const { services } = test;
  const home = await makeHome();
  const devices = flows(services, home);
  t.after(async () => {
    devices.stop();
    await rm(home, { recursive: true, force: true });
  });
  const start = await devices.start('admin', signIn);
  await settle(devices, start.id);
  const account = await services.git.getAccount(signIn.label);
  const login = await secretOf(services, account);
  const bin = join(home, 'locked');
  await writeFile(
    bin,
    `#!${process.execPath}\nconsole.error('keyring locked rawFakeSecret');process.exit(1)`,
    { mode: 0o700 }
  );
  let now = NOW;
  let calls = 0;
  let status = 503;
  const host = {
    home,
    nodeId: 'alpha',
    now: () => now,
    gh: bin,
    fetch: async () => {
      calls++;
      if (status === 0) {
        throw new Error('network rawFakeSecret');
      }
      if (status === 408) {
        throw new DOMException('rawFakeSecret', 'TimeoutError');
      }
      return Response.json(
        { login: 'alice', message: 'rawFakeSecret' },
        {
          status,
          headers: status === 403 ? { 'retry-after': '60' } : {},
        }
      );
    },
  };
  const deps = { services, host };
  // A person's accounts come with a Git service made for each request.
  const anew = () => ({
    services: { ...services, git: { ...services.git } },
    host,
  });
  const cached = await httpsToken(deps, account);
  assert.equal(cached.token, login.accessToken);
  host.gh = FAKE_CLI;
  await writeFile(
    join(cliLoginDir(home, login.dir), 'gh', 'token'),
    'replacementFakeSecret'
  );
  let delay = 30_000;
  for (const code of [503, 0, 408, 429, 403]) {
    status = code;
    const before = calls;
    now += delay - 1;
    await httpsToken(anew(), account);
    assert.equal(calls, before);
    now++;
    const shared = await httpsToken(deps, account);
    assert.equal(calls, before + 1);
    assert.equal(shared.token, login.accessToken);
    assert.equal(shared.expiresAt, login.expiresAt);
    const kept = await secretOf(services, account);
    assert.deepEqual(kept, login);
    delay = Math.min(300_000, delay * 2);
  }
  now = login.expiresAt - 60_000;
  await assert.rejects(httpsToken(deps, account), error => {
    assert.doesNotMatch(
      String(error),
      /sign in|rawFakeSecret|replacementFakeSecret/
    );
    return needsCredential(error);
  });
  status = 200;
  now += delay;
  await refreshCliAccounts(deps, true);
  const recovered = await secretOf(services, account);
  assert.equal(recovered.accessToken, 'replacementFakeSecret');
  assert.equal(recovered.refreshedAt, now);
  const check = await testAccount({ ...deps, home }, account.id);
  assert.match(check.detail, /desktop keyring.*GitHub App/);
});

for (const status of [401, 403]) {
  it(`blocks the old token on owner and peers after HTTP ${status}`, async t => {
    await using test = await createTestServices();
    const { services } = test;
    const home = await makeHome();
    const devices = flows(services, home);
    t.after(async () => {
      devices.stop();
      await rm(home, { recursive: true, force: true });
    });
    const start = await devices.start('admin', signIn);
    await settle(devices, start.id);
    const account = await services.git.getAccount(signIn.label);
    for (const nodeId of ['alpha', 'beta']) {
      const host = {
        home,
        nodeId,
        gh: FAKE_CLI,
        now: () => NOW,
        fetch: async () =>
          Response.json({ message: 'rawFakeSecret' }, { status }),
      };
      await assert.rejects(httpsToken({ services, host }, account), error => {
        assert.match(String(error), /sign in again/);
        assert.doesNotMatch(String(error), /rawFakeSecret/);
        return needsCredential(error);
      });
    }
    const kept = await secretOf(services, account);
    assert.equal(kept.failed, true);
  });
}

it('honours a shorter issuer deadline even during refresh backoff', async t => {
  await using test = await createTestServices();
  const { services } = test;
  const home = await makeHome();
  const devices = flows(services, home);
  t.after(async () => {
    devices.stop();
    await rm(home, { recursive: true, force: true });
  });
  const start = await devices.start('admin', signIn);
  await settle(devices, start.id);
  const account = await services.git.getAccount(signIn.label);
  for (const nodeId of ['alpha', 'alpha', 'beta']) {
    const host = {
      home,
      nodeId,
      gh: FAKE_CLI,
      now: () => NOW,
      fetch: async () =>
        Response.json(
          { login: 'alice' },
          {
            headers: {
              'github-authentication-token-expiration':
                '2026-12-18 12:00:30 UTC',
            },
          }
        ),
    };
    await assert.rejects(
      httpsToken({ services, host }, account),
      needsCredential
    );
  }
  const login = await secretOf(services, account);
  assert.equal(login.expiresAt, NOW + 30_000);
  assert.ok(!login.failed);
});
