import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { drawQr } from '#core/qr.mjs';
import { createProvidersModule } from '#providers/index.mjs';
import { startPipeTerminal } from '#providers/login-terminal.mjs';
import { ownerSession, startTestDaemon } from '#test/daemon.mjs';
import { waitUntil } from '#test/wait.mjs';

import { cli } from './fixtures/cli.mjs';

/** @import { CliResult } from './fixtures/cli.mjs' */
/** @import { TestDaemon } from '#test/types.d.ts' */

const FAKE_LOGIN = fileURLToPath(import.meta.resolve('#test/fake-login.mjs'));

/** @type {TestDaemon} */
let d;

before(async () => {
  d = await startTestDaemon({
    modules: [createProvidersModule({ terminals: startPipeTerminal })],
    seed: {
      projects: [],
      people: [],
      accounts: [],
      settings: {
        providers: {
          claude: { command: FAKE_LOGIN },
          codex: { command: FAKE_LOGIN },
        },
      },
    },
  });
});

after(async () => {
  await d.stop();
});

/**
 * Runs the CLI against the test daemon.
 *
 * @param {string[]} args - The arguments
 * @param {{ stdin?: string }} [options] - What to put on stdin
 * @returns {Promise<CliResult>}
 */
const run = (args, options = {}) =>
  cli(args, { env: { VESPIARY_SOCKET: d.socket }, stdin: options.stdin });

/**
 * Adds a CLI-login account and sets what the fake CLI does in its home.
 *
 * @param {string} provider - The provider
 * @param {Record<string, unknown>} behaviour - fake-login.json
 * @returns {Promise<string>} The account id
 */
const addAccount = async (provider, behaviour) => {
  const label = `l${Math.random().toString(36).slice(2, 8)}`;
  const added = await run([
    'accounts',
    'add',
    '--accept-terms',
    provider,
    '--cli-login',
    '--label',
    label,
    '--json',
  ]);
  assert.equal(added.code, 0, added.stderr);
  const { id } = added.json();
  const home = join(d.home, 'accounts', id);
  await mkdir(home, { recursive: true, mode: 0o700 });
  await writeFile(join(home, 'fake-login.json'), JSON.stringify(behaviour));

  return id;
};

/**
 * The links in a text, each without its query, parsed rather than matched so
 * a host elsewhere in the text cannot pass for the one expected.
 *
 * @param {string} text - The output
 * @returns {string[]} Each link's origin and path
 */
const linksIn = text =>
  (text.match(/https:\/\/\S+/g) ?? []).map(link => {
    const url = new URL(link);

    return `${url.origin}${url.pathname}`;
  });

describe('vespiary accounts login', () => {
  it('offers the manual command for each guided sign-in method', async () => {
    const admin = await d.services.tokens.create({
      label: 'login',
      role: 'admin',
    });
    for (const provider of ['codex', 'claude']) {
      const id = await addAccount(provider, {});
      const response = await d.httpFetch(`/api/v1/accounts/${id}/login`, {
        token: admin.token,
      });
      const { flows } = await response.json();
      const flags =
        provider === 'codex'
          ? ['login --device-auth']
          : ['auth login --claudeai', 'auth login --console'];
      assert.equal(flows.length, flags.length);
      for (const [index, args] of flags.entries()) {
        assert.ok(flows[index].command.endsWith(`${FAKE_LOGIN} ${args}`));
      }
    }
  });

  it('prints the link and device code, then waits for the sign-in', async () => {
    const id = await addAccount('codex', { autoApproveMs: 2500 });
    const result = await run(['accounts', 'login', id]);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(
      linksIn(result.stdout).some(
        link => link === 'https://auth.openai.com/codex/device'
      ),
      result.stdout
    );
    assert.match(result.stdout, /ABCD-12345/);
    assert.doesNotMatch(result.stdout, /evil\.example/);
    assert.match(result.stdout, /is signed in: logged in/);
  });

  it('takes the pasted code from stdin', async () => {
    const id = await addAccount('claude', {});
    const result = await run(['accounts', 'login', id, '--json'], {
      stdin: 'good-code#state\n',
    });
    assert.equal(result.code, 0, result.stderr);
    assert.ok(
      linksIn(result.stderr).some(
        link => link === 'https://claude.com/cai/oauth/authorize'
      ),
      result.stderr
    );
    const session = result.json();
    assert.equal(session.state, 'done');
    assert.equal(session.method, 'claudeai');
    assert.equal(session.url, null);
  });

  it('signs a new account in with add --login', async () => {
    const result = await run(
      [
        'accounts',
        'add',
        '--accept-terms',
        'claude',
        '--cli-login',
        '--login',
        '--method',
        'console',
      ],
      { stdin: 'good-code#state\n' }
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /added claude\/default/);
    assert.match(result.stdout, /is signed in/);
  });

  it('exits 1 when the sign-in fails, and lists methods with --print', async () => {
    const id = await addAccount('codex', { mode: 'fail' });
    const failed = await run(['accounts', 'login', id]);
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /sign-in failed: the CLI exited with code 3/);

    const printed = await run(['accounts', 'login', id, '--print']);
    assert.equal(printed.code, 0, printed.stderr);
    assert.match(
      printed.stdout,
      /methods: device \(ChatGPT, with a device code\)/
    );
    assert.match(printed.stdout, /CODEX_HOME=\S+ \S+ login/);
  });

  it('serves a sign-in only to admins, and only to the one who started it', async () => {
    const id = await addAccount('codex', { mode: 'hang' });
    const admin = await d.services.tokens.create({ label: 'a', role: 'admin' });
    const other = await d.services.tokens.create({ label: 'b', role: 'admin' });
    const viewer = await d.services.tokens.create({
      label: 'v',
      role: 'observer',
    });
    const denied = await d.httpFetch(`/api/v1/accounts/${id}/login`, {
      method: 'POST',
      token: viewer.token,
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(denied.status, 403);

    const started = await d.httpFetch(`/api/v1/accounts/${id}/login`, {
      method: 'POST',
      token: admin.token,
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(started.status, 201);
    assert.equal(started.headers.get('cache-control'), 'no-store');
    const session = await started.json();
    const path = `/api/v1/login-sessions/${session.id}`;

    const foreign = await d.httpFetch(path, { token: other.token });
    assert.equal(foreign.status, 404);
    const own = await d.httpFetch(path, { token: admin.token });
    assert.equal(own.status, 200);

    const cancelled = await d.httpFetch(path, {
      method: 'DELETE',
      token: admin.token,
    });
    const body = await cancelled.json();
    assert.equal(body.state, 'cancelled');
    const audit = await d.services.audit.list({});
    const rows = audit.filter((/** @type {any} */ row) =>
      String(row.action).startsWith('account.login')
    );
    assert.ok(rows.length >= 2);
    assert.doesNotMatch(JSON.stringify(rows), /openai|ABCD/);
  });

  it('goes on with a sign-in whose person confirmed with the passkey meanwhile', async () => {
    const id = await addAccount('claude', {});
    const olive = await d.services.people.create({
      name: 'Olive',
      roles: ['owner'],
    });
    const { post, confirm } = await ownerSession(d, olive.id);
    const other = await ownerSession(d, olive.id);
    const started = await post(`/accounts/${id}/login`, {});
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const path = `/login-sessions/${started.body.id}/code`;
    await confirm();
    const foreign = await other.post(path, { code: 'good-code#state' });
    assert.equal(foreign.status, 404);
    await waitUntil(
      async () => {
        const pasted = await post(path, { code: 'good-code#state' });
        assert.notEqual(pasted.status, 404, JSON.stringify(pasted.body));

        return pasted.status === 200;
      },
      { what: 'the pasted code' }
    );
  });

  it("draws a sign-in's link as a QR code for the one who started it, never cached", async () => {
    const id = await addAccount('codex', { mode: 'hang' });
    const admin = await d.services.tokens.create({ label: 'q', role: 'admin' });
    const other = await d.services.tokens.create({ label: 'r', role: 'admin' });
    const viewer = await d.services.tokens.create({
      label: 's',
      role: 'observer',
    });
    const started = await d.httpFetch(`/api/v1/accounts/${id}/login`, {
      method: 'POST',
      token: admin.token,
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const session = await started.json();
    const path = `/api/v1/login-sessions/${session.id}`;
    await waitUntil(
      async () => {
        const response = await d.httpFetch(path, { token: admin.token });
        const body = await response.json();

        return body.url !== null;
      },
      { what: 'the sign-in link' }
    );

    const own = await d.httpFetch(`${path}/qr`, { token: admin.token });
    assert.equal(own.status, 200);
    assert.equal(own.headers.get('cache-control'), 'no-store');
    const drawn = await own.json();
    const svg = await drawQr('https://auth.openai.com/codex/device', 'svg');
    assert.deepEqual(drawn, {
      url: 'https://auth.openai.com/codex/device',
      svg,
    });
    const terminal = await d.httpFetch(`${path}/qr?format=terminal`, {
      token: admin.token,
    });
    const text = await terminal.json();
    assert.match(text.terminal, /▄/);

    const foreign = await d.httpFetch(`${path}/qr`, { token: other.token });
    assert.equal(foreign.status, 404);
    assert.equal(foreign.headers.get('cache-control'), 'no-store');
    const denied = await d.httpFetch(`${path}/qr`, { token: viewer.token });
    assert.equal(denied.status, 403);
    const unknown = await d.httpFetch(`${path}/qr?format=png`, {
      token: admin.token,
    });
    assert.equal(unknown.status, 400);

    await d.httpFetch(path, { method: 'DELETE', token: admin.token });
    const ended = await d.httpFetch(`${path}/qr`, { token: admin.token });
    assert.equal(ended.status, 409);
  });

  it("cancels a sign-in it stops following, and --cancel stops anyone's", async () => {
    const id = await addAccount('claude', {});
    const rejected = await run(['accounts', 'login', id], {
      stdin: 'not a code; rm -rf /\n',
    });
    assert.notEqual(rejected.code, 0);
    const rows = await d.services.audit.list({});
    const last = rows
      .filter((/** @type {any} */ row) => row.target === id)
      .find((/** @type {any} */ row) => row.action === 'account.login.fail');
    assert.equal(last?.data?.state, 'cancelled');

    const hung = await addAccount('codex', { mode: 'hang' });
    const admin = await d.services.tokens.create({ label: 'c', role: 'admin' });
    const started = await d.httpFetch(`/api/v1/accounts/${hung}/login`, {
      method: 'POST',
      token: admin.token,
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(started.status, 201);
    const blocked = await run(['accounts', 'login', hung]);
    assert.notEqual(blocked.code, 0);
    assert.match(blocked.stderr, /--cancel/);

    const cancelled = await run(['accounts', 'login', hung, '--cancel']);
    assert.equal(cancelled.code, 0, cancelled.stderr);
    assert.match(cancelled.stdout, /cancelled the sign-in/);
    const again = await run(['accounts', 'login', hung, '--cancel']);
    assert.notEqual(again.code, 0);
    assert.match(again.stderr, /no sign-in/);
  });
});
