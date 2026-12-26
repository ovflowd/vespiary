import assert from 'node:assert/strict';
import { access, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { isProcessAlive } from '#core/proc.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { waitUntil } from '#test/wait.mjs';
import { KV_NAMESPACE } from '#updates/constants.mjs';
import { withNodeLock } from '#updates/state.mjs';

import { detectVersion, detectWithLogin } from '../detect.mjs';
import { createProvidersModule } from '../index.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/**
 * Checks whether a fixture path exists, treating access failures as absence.
 *
 * @param {string} path - The fixture path
 * @returns {Promise<boolean>} Whether it exists
 */
const exists = async path => {
  try {
    await access(path);

    return true;
  } catch {
    return false;
  }
};

/**
 * @param {string} script - Fake npm body
 * @returns {Promise<{ env: { PATH: string;
 * HOME: string;
 * HTTPS_PROXY: string;
 * TMPDIR: string | undefined;
 * };
 * daemon: TestDaemon;
 * post: (id: string) => Promise<Response>;
 * }>}
 */
const fixture = async script => {
  const env = {
    PATH: '',
    HOME: '',
    HTTPS_PROXY: 'http://user:canary-password@proxy',
    TMPDIR: process.env.TMPDIR,
  };
  const daemon = await startTestDaemon({
    modules: [createProvidersModule({ env })],
  });
  const bin = join(daemon.home, '.local', 'bin');
  await mkdir(bin, { recursive: true, mode: 0o755 });
  env.HOME = daemon.home;
  env.PATH = `${bin}:${daemon.home}`;
  await writeFile(
    join(daemon.home, 'npm'),
    `#!/bin/sh
echo "$*" >> "$HOME/calls"
if [ "$1" = prefix ]; then echo "$HOME"; exit; fi
${script}
`,
    { mode: 0o755 }
  );
  return {
    env,
    daemon,
    post: (/** @type {string} */ id) =>
      daemon.adminFetch(`/api/v1/login-tools/${id}`, { method: 'POST' }),
  };
};

it('keeps credential-bearing installer stderr out of responses and audit rows', async () => {
  const f = await fixture('echo "$HTTPS_PROXY canary-password" >&2; exit 1');
  await using daemon = f.daemon;
  const response = await f.post('codex');
  const body = await response.text();
  assert.equal(response.status, 503, body);
  assert.doesNotMatch(body, /canary-password/);
  const entries = await daemon.services.audit.list({});
  assert.doesNotMatch(JSON.stringify(entries), /canary-password/);
});

it('audits the actor, node, tool and both installation outcomes', async () => {
  const f = await fixture(
    'case "$*" in *codex*) exit 1;; esac\n/bin/cp /bin/true "$HOME/.local/bin/copilot"'
  );
  await using daemon = f.daemon;
  await f.post('codex');
  await f.post('copilot');
  const entries = await daemon.services.audit.list({
    action: 'login-tool.install',
  });
  for (const [tool, outcome] of [
    ['codex', 'failed'],
    ['copilot', 'success'],
  ]) {
    const row = entries.find(
      entry =>
        entry.target?.endsWith(`:${tool}`) &&
        /** @type {any} */ (entry.data).outcome === outcome
    );
    assert.ok(row?.actor);
    assert.deepEqual(row.data, {
      tool,
      outcome,
      node: daemon.daemon.ctx.nodeId,
    });
  }
});

it('leaves other users no write access to what it installed', async t => {
  if (process.platform === 'win32') {
    t.skip('file modes');
    return;
  }
  const f = await fixture(
    'umask 007\n/bin/cp /bin/true "$HOME/.local/bin/copilot"\n/bin/chmod 775 "$HOME/.local/bin/copilot"'
  );
  await using daemon = f.daemon;
  const { config } = daemon.daemon.ctx;
  config.executor = { ...config.executor, agentUser: 'agent' };
  const response = await f.post('copilot');
  assert.equal(response.status, 200);
  const { mode } = await stat(join(daemon.home, '.local/bin/copilot'));
  assert.equal((mode & 0o777).toString(8), '755');
});

it('ignores a writable global npm prefix and only plans checked releases for Git', async () => {
  const f = await fixture('exit 1');
  await using daemon = f.daemon;
  await f.post('codex');
  const calls = await readFile(join(daemon.home, 'calls'), 'utf8');
  assert.ok(
    calls.startsWith(`install --global --prefix ${daemon.home}/.local `),
    calls
  );
  await writeFile(join(daemon.home, 'brew'), '#!/bin/sh\nexit 1', {
    mode: 0o755,
  });
  const { localPlan } = await import('../login-install.mjs');
  for (const id of /** @type {const} */ (['gh', 'glab'])) {
    const plan = await localPlan(id, f.env);
    assert.equal(plan?.command, process.execPath);
    assert.match(plan?.args[0] ?? '', /install-release\.mjs$/);
  }
  f.env.PATH = daemon.home;
  const refused = await f.post('gh');
  assert.equal(refused.status, 409);
});

it('keeps subcommand exit 127 and missing interpreters distinct from absent CLIs', async () => {
  const f = await fixture(
    'if [ "$1" = --version ]; then echo 1.2.3; else exit 127; fi'
  );
  await using daemon = f.daemon;
  const result = await detectWithLogin(
    { fallback: 'npm', statusArgs: ['login'] },
    { env: { PATH: f.env.PATH } }
  );
  assert.equal(result.installed, true);
  assert.equal(result.authenticated, false);
  const broken = join(daemon.home, 'broken');
  await writeFile(broken, '#!/nonexistent/interpreter\n', { mode: 0o755 });
  const detected = await detectVersion(broken, undefined);
  assert.notEqual(detected.errorCode, 'ENOENT');
});

it('offers configuration repair and refuses repeated installs for a custom command', async () => {
  const f = await fixture('exit 1');
  await using daemon = f.daemon;
  await daemon.services.settings.update('providers', {
    codex: { command: '/opt/custom/codex' },
  });
  const response = await daemon.adminFetch('/api/v1/login-tools');
  const body = await response.json();
  const tool = body.tools.find(
    (/** @type {any} */ entry) => entry.id === 'codex'
  );
  assert.match(tool.message, /providers\.codex\.command/);
  assert.equal(tool.canInstall, false);
  assert.equal(tool.command, null);
  for (let i = 0; i < 2; i++) {
    const refused = await f.post('codex');
    assert.equal(refused.status, 409);
  }
  const created = await exists(join(daemon.home, 'calls'));
  assert.equal(created, false);
});

it('refuses to install during a pending node update', async () => {
  const f = await fixture('exit 1');
  await using daemon = f.daemon;
  await daemon.services.kv.set(
    KV_NAMESPACE,
    `request:${daemon.daemon.ctx.nodeId}`,
    { state: 'running' }
  );
  const response = await f.post('copilot');
  assert.equal(response.status, 409);
  const created = await exists(join(daemon.home, 'calls'));
  assert.equal(created, false);
});

it('cancels the installer when its client disconnects', async () => {
  const f = await fixture('/bin/sleep 5; exit 1');
  await using daemon = f.daemon;
  const client = request({
    socketPath: daemon.socket,
    path: '/api/v1/login-tools/copilot',
    method: 'POST',
  });
  client.on('error', () => {});
  client.end();
  await waitUntil(() => exists(join(daemon.home, 'calls')));
  client.destroy();
  await waitUntil(async () => {
    const rows = await daemon.services.audit.list({
      action: 'login-tool.install',
    });
    return rows.some(
      row => /** @type {any} */ (row.data).outcome === 'cancelled'
    );
  });
});

it('serializes different tools while an installer is running', async () => {
  const f = await fixture('/bin/sleep 1; exit 1');
  await using daemon = f.daemon;
  const first = f.post('codex');
  await waitUntil(() => exists(join(daemon.home, 'calls')));
  const second = await f.post('copilot');
  await first;
  assert.equal(second.status, 409);
});

for (const outcome of ['timeout', 'cancelled']) {
  it(`waits for a stalled installer's descendants on ${outcome}`, async () => {
    const f = await fixture('/bin/sleep 30 & echo $! > "$HOME/pid"; wait');
    await using daemon = f.daemon;
    const controller = new AbortController();
    const pidFile = join(daemon.home, 'pid');
    const { runInstaller } = await import('../login-install.mjs');
    const running = runInstaller(
      { command: 'npm', args: [] },
      f.env,
      controller.signal,
      outcome === 'timeout' ? 500 : 5000
    );
    await waitUntil(() => exists(pidFile));
    if (outcome === 'cancelled') {
      controller.abort();
    }
    const result = await running;
    assert.equal(result, outcome);
    const pid = await readFile(pidFile, 'utf8');
    try {
      process.kill(Number(pid), 0);
    } catch (error) {
      assert.equal(/** @type {NodeJS.ErrnoException} */ (error).code, 'ESRCH');
      return;
    }
    const alive = await isProcessAlive(Number(pid), null);
    assert.equal(alive, false);
  });
}

it('reaps a setsid installer before a queued update takes the lock', async () => {
  const f = await fixture(`
/usr/bin/setsid /bin/sh -c 'echo $$ > "$HOME/pid"; /bin/sleep 1.5; echo late > "$HOME/.local/bin/late"' &
wait
`);
  await using daemon = f.daemon;
  const { runInstaller } = await import('../login-install.mjs');
  const { nodeId } = daemon.daemon.ctx;
  const pidFile = join(daemon.home, 'pid');
  const running = withNodeLock(nodeId, () =>
    runInstaller(
      { command: 'npm', args: [] },
      f.env,
      new AbortController().signal,
      500
    )
  );
  await waitUntil(() => exists(pidFile));
  const contents = await readFile(pidFile, 'utf8');
  const pid = Number(contents);
  process.kill(pid, 0);
  const update = withNodeLock(nodeId, async () => {
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  });
  const [outcome] = await Promise.all([running, update]);
  assert.equal(outcome, 'timeout');
  await sleep(1600);
  const created = await exists(join(daemon.home, '.local/bin/late'));
  assert.equal(created, false);
});
