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
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  cliLoginFlow,
  cliLoginDir,
  readCliToken,
  startCliLogin,
  sweepCliLogins,
} from '#git/cli-login.mjs';
import { checkCliLogin } from '#git/cli-sessions.mjs';
import { httpsToken } from '#git/credentials.mjs';
import { createDeviceFlows } from '#git/device.mjs';
import { accountInput } from '#git/inputs.mjs';
import { jobTools } from '#git/job-tools.mjs';
import { readLoginOutput } from '#providers/login-output.mjs';
import { createTestServices } from '#test/services.mjs';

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
 * @returns {ReturnType<typeof createDeviceFlows>} The flows
 */
const flows = (services, home) =>
  createDeviceFlows({
    services,
    host: {
      fetch: async () => {
        throw new Error('no host call expected');
      },
      now: () => NOW,
      home,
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
  for (let tries = 0; tries < 100; tries += 1) {
    const view = await devices.pollNow(id, 'admin');
    if (view.state !== 'waiting') {
      return view;
    }

    await sleep(50);
  }

  throw new Error('the sign-in never ended');
};

/**
 * Waits until a sign-in directory is gone: cleanup runs after the session
 * ends.
 *
 * @param {string} home - The home
 * @returns {Promise<string[]>} The directories left
 */
const cleaned = async home => {
  for (let tries = 0; tries < 50; tries += 1) {
    const left = await logins(home);
    if (left.length === 0) {
      return left;
    }

    await sleep(20);
  }

  const left = await logins(home);

  return left;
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
        host: { fetch, now: () => NOW, home, gh: FAKE_CLI },
      };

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
      const afterFailure = await cleaned(home);
      assert.deepEqual(afterFailure, []);

      await behave(home, { mode: 'hang' });
      const waiting = await devices.start('admin', input);
      assert.equal(devices.cancel(waiting.id, 'admin').state, 'cancelled');
      const afterCancel = await cleaned(home);
      assert.deepEqual(afterCancel, []);

      await behave(home, { mode: 'silent' });
      const slow = createDeviceFlows({
        services: t.services,
        host: { fetch, now: () => NOW, home, gh: FAKE_CLI },
        log: { warn() {} },
        cliCodeWaitMs: 300,
      });
      await assert.rejects(slow.start('admin', input), {
        code: 'E_UNAVAILABLE',
        message: 'gh showed no sign-in code in time',
      });
      const afterSilence = await cleaned(home);
      assert.deepEqual(afterSilence, []);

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
      const afterMissing = await cleaned(home);
      assert.deepEqual(afterMissing, []);
      const accounts = await t.services.git.listAccounts();
      assert.deepEqual(accounts, []);
    } finally {
      devices.stop();
      await rm(home, { recursive: true, force: true });
    }
  });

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
    const host = { fetch, now: () => NOW, home, gh: FAKE_CLI };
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
      for (let tries = 0; tries < 100; tries += 1) {
        const exit = await run.terminal.exit();
        if (exit) {
          return run;
        }

        await sleep(20);
      }

      throw new Error('gh never exited');
    };

    const cancelled = await signedInRun();
    const list = t.services.git.listAccounts;
    let wanted = true;
    t.services.git.listAccounts = async () => {
      wanted = false;
      return list();
    };
    const pending = checkCliLogin(deps, input, cancelled, () => wanted);
    const competing = await checkCliLogin(deps, input, cancelled, () => wanted);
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
    const refused = await checkCliLogin(deps, input, raced, () => true);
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
    for (const script of [
      '#!/nonexistent/interpreter\n',
      '#!/bin/sh\nexit 127\n',
    ]) {
      await writeFile(bin, script, { mode: 0o755 });
      await assert.rejects(
        readCliToken({ cli, bin, dir, host: 'example.com' }),
        /CLI failed to run/
      );
    }
  }
});
