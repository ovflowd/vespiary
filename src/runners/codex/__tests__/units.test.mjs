import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { isAccessible } from '#core/fs.mjs';
import { MAX_SLOTS } from '#runners/constants.mjs';
import {
  githubInstallOptions,
  githubManifest,
} from '#runners/github/install.mjs';
import { installManifest, installOptions } from '#runners/install-options.mjs';
import { kindOptions, runnerKind } from '#runners/kinds.mjs';
import { FAKE_CODEX } from '#test/codex-driver.mjs';
import { waitUntil } from '#test/wait.mjs';

import { START_MARKER } from '../constants.mjs';
import {
  codexInstallManifest,
  codexInstallOptions,
  planCodexInstall,
} from '../install.mjs';
import { readCodexManifest } from '../manifest.mjs';
import { readPairOutput, readServerLog } from '../status.mjs';
import {
  renderCodexLoginUnit,
  renderCodexPairUnit,
  renderCodexPolkitRule,
  renderCodexResetUnit,
  renderCodexUnit,
} from '../units.mjs';

/**
 * A file of the repository as text.
 *
 * @param {string} path - Relative to the repository root
 * @returns {Promise<string>} Its text
 */
const readText = path =>
  readFile(new URL(`../../../../${path}`, import.meta.url), 'utf8');

/**
 * Runs the fake Codex with a CODEX_HOME until it exits.
 *
 * @param {string[]} args - Its argv
 * @param {string} home - CODEX_HOME
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
 * How it ended and what it printed
 */
const runFake = async (args, home) => {
  const child = spawn(process.execPath, [FAKE_CODEX, ...args], {
    env: { PATH: process.env.PATH ?? '', CODEX_HOME: home },
  });
  let stdout = '';
  let stderr = '';

  child.stdout.on('data', chunk => {
    stdout += chunk;
  });
  child.stderr.on('data', chunk => {
    stderr += chunk;
  });

  const [code] = await once(child, 'exit');

  return { code, stdout, stderr };
};

describe('codex runner units', () => {
  const options = codexInstallOptions({ instances: 2 });
  const manifest = codexInstallManifest(options);

  it('runs each instance as its own user with CODEX_HOME outside /tmp', () => {
    const unit = renderCodexUnit(manifest, options);

    assert.match(unit, /^User=vespiary-codex-%i$/m);
    assert.match(
      unit,
      /^Environment=CODEX_HOME=\/var\/lib\/vespiary-codex\/home\/%i\/\.codex$/m
    );
    assert.match(
      unit,
      /^ExecStart=\/var\/lib\/vespiary-codex\/bin\/codex-run %i$/m
    );
    assert.match(unit, /^KillSignal=SIGINT$/m);
    assert.match(unit, /^KillMode=mixed$/m);
    assert.match(unit, /^NoNewPrivileges=yes$/m);
    assert.match(unit, /^SocketBindDeny=tcp:7700$/m);
    assert.match(
      unit,
      new RegExp(`^ExecStartPre=/bin/echo ${START_MARKER}$`, 'm')
    );
    // Codex's bubblewrap sandbox needs user namespaces.
    assert.doesNotMatch(unit, /RestrictNamespaces/);
    assert.doesNotMatch(unit, /\/tmp/);
  });

  it('sends pairing codes to a daemon-only file, never the log', () => {
    const pair = renderCodexPairUnit(manifest);

    assert.match(pair, /^Type=oneshot$/m);
    assert.match(pair, /^ExecStart=\S+ remote-control pair --json$/m);
    assert.match(
      pair,
      /^StandardOutput=truncate:\/var\/lib\/vespiary-codex\/out\/pair-%i\.json$/m
    );
    assert.doesNotMatch(pair, /^StandardOutput=.*logs/m);

    const login = renderCodexLoginUnit(manifest);

    assert.match(login, /^ExecStart=\S+ login --device-auth$/m);
    assert.match(login, /^RuntimeMaxSec=16min$/m);
  });

  it('resets an instance as its own user: signs out, then empties its home and work', () => {
    const reset = renderCodexResetUnit(manifest);

    assert.match(reset, /^Type=oneshot$/m);
    assert.match(reset, /^User=vespiary-codex-%i$/m);
    assert.match(
      reset,
      /^Conflicts=vespiary-codex@%i\.service vespiary-codex-login@%i\.service vespiary-codex-pair@%i\.service$/m
    );
    assert.match(reset, /^ExecStart=-\S+\/bin\/codex logout$/m);
    assert.match(
      reset,
      /^ExecStart=\/usr\/bin\/find \/var\/lib\/vespiary-codex\/home\/%i \/var\/lib\/vespiary-codex\/work\/%i -mindepth 1 -delete$/m
    );
    assert.match(
      reset,
      /^ExecStart=\/usr\/bin\/install -d -m 0700 -- \/var\/lib\/vespiary-codex\/home\/%i\/\.codex$/m
    );
    assert.ok(
      planCodexInstall({ instances: 1 }).steps.some(
        step =>
          step.kind === 'write' &&
          step.path === '/etc/systemd/system/vespiary-codex-reset@.service'
      )
    );
  });

  it('lets the daemon drive only the installed instances', () => {
    const rule = renderCodexPolkitRule(manifest, 'vespiary');

    assert.match(rule, /vespiary-codex@\(1\|2\)/);
    assert.match(
      rule,
      /\(vespiary-codex-pair\|vespiary-codex-login\|vespiary-codex-reset\)@\(1\|2\)/
    );
    assert.match(rule, /subject\.user !== "vespiary"/);
  });

  it("plans users, private homes and an output directory of root's", () => {
    const plan = planCodexInstall({ instances: 1 });
    const dirs = plan.steps.flatMap(step =>
      step.kind === 'dir' ? [step] : []
    );
    const home = dirs.find(
      step => step.path === '/var/lib/vespiary-codex/home/1'
    );
    const out = dirs.find(step => step.path === '/var/lib/vespiary-codex/out');
    const config = dirs.find(
      step => step.path === '/var/lib/vespiary-codex/config/1'
    );

    assert.deepEqual([home?.owner, home?.mode], ['vespiary-codex-1', 0o700]);
    // Only root may change the directory; the files in it are the daemon's.
    assert.deepEqual(
      [out?.owner, out?.group, out?.mode],
      ['root', 'vespiary', 0o750]
    );
    // Made anew on every install.
    const cleared = plan.steps.findIndex(
      step =>
        step.kind === 'run' && step.argv.join(' ') === `rm -rf -- ${out?.path}`
    );
    assert.ok(
      cleared !== -1 && cleared < plan.steps.indexOf(/** @type {any} */ (out))
    );
    assert.deepEqual(
      [config?.owner, config?.group, config?.mode],
      ['vespiary', 'vespiary-codex-1', 0o2750]
    );
    assert.ok(
      plan.steps.some(
        step =>
          step.kind === 'write' &&
          step.path === '/etc/vespiary/runners-codex.json'
      )
    );
    assert.ok(
      plan.steps.some(
        step => step.kind === 'line' && step.line === 'vespiary-codex-1'
      )
    );
    for (const script of ['codex-credential', 'codex-run']) {
      const step = plan.steps.find(
        item =>
          item.kind === 'write' &&
          item.path === `/var/lib/vespiary-codex/bin/${script}`
      );

      assert.equal(step?.kind === 'write' && step.mode, 0o755, script);
    }
  });

  it('gives its users no uid that Claude or GitHub slots on the same node have', () => {
    const count = MAX_SLOTS;
    const uids = [
      ...installManifest(installOptions({ instances: count })).slots,
      ...(githubManifest(githubInstallOptions({ maxSlots: count }, null), null)
        .github?.slots ?? []),
      ...codexInstallManifest(codexInstallOptions({ instances: count }))
        .instances,
    ].map(entry => entry.uid);

    assert.equal(uids.length, 3 * count);
    assert.equal(new Set(uids).size, uids.length);
  });

  it('refuses a root under /tmp and other unsafe options', () => {
    assert.throws(() => codexInstallOptions({ root: '/tmp/codex' }), /\/tmp/);
    assert.throws(() => codexInstallOptions({ instances: 0 }), /instances/);
    assert.throws(() => codexInstallOptions({ cpuQuota: 'lots' }), /--cpu/);
    assert.throws(
      () => codexInstallOptions({ vespiaryUser: 'x"; rm' }),
      /not a user name/
    );
  });

  it('ships deploy/systemd copies equal to what it renders', async () => {
    const single = codexInstallOptions({ instances: 1 });
    const installed = codexInstallManifest(single);
    const server = await readText('deploy/systemd/vespiary-codex@.service');
    const pair = await readText('deploy/systemd/vespiary-codex-pair@.service');
    const login = await readText(
      'deploy/systemd/vespiary-codex-login@.service'
    );
    const reset = await readText(
      'deploy/systemd/vespiary-codex-reset@.service'
    );

    assert.equal(server, renderCodexUnit(installed, single));
    assert.equal(pair, renderCodexPairUnit(installed));
    assert.equal(login, renderCodexLoginUnit(installed));
    assert.equal(reset, renderCodexResetUnit(installed));
  });
});

describe('codex manifest', () => {
  /** @type {string} */
  let dir;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'vespiary-codex-manifest-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads what the install writes, and nothing on a node without it', async () => {
    const path = join(dir, 'runners-codex.json');
    const manifest = codexInstallManifest(codexInstallOptions({}));

    const missing = await readCodexManifest(path);

    assert.equal(missing, null);
    await writeFile(path, JSON.stringify(manifest));

    const read = await readCodexManifest(path);

    assert.deepEqual(read, manifest);
    await writeFile(path, JSON.stringify({ ...manifest, kind: 'claude' }));
    await assert.rejects(readCodexManifest(path), /not valid/);
  });
});

describe('codex status output', () => {
  it('reads only what follows the newest start marker', () => {
    const old = JSON.stringify({ mode: 'foreground', status: 'connected' });
    const text = [
      START_MARKER,
      old,
      START_MARKER,
      'Error: remote control requires ChatGPT authentication',
    ].join('\n');
    const log = readServerLog(text);

    assert.equal(log.connected, null);
    assert.match(String(log.lastError), /requires ChatGPT/);
    assert.equal(readServerLog('no marker').started, false);

    const ready = readServerLog(
      `${START_MARKER}\n${JSON.stringify({ mode: 'foreground', status: 'connecting', serverName: 'host' })}\n`
    );

    assert.deepEqual([ready.connected, ready.serverName], [false, 'host']);
  });

  it('shows the manual pairing code, never the QR payload', () => {
    const shown = readPairOutput(
      JSON.stringify({
        pairingCode: 'qr-secret',
        manualPairingCode: 'ABCD-EFGH',
        expiresAt: 1_900_000_000,
      })
    );

    assert.deepEqual(shown, {
      code: 'ABCD-EFGH',
      expiresAt: 1_900_000_000_000,
    });
    assert.doesNotMatch(JSON.stringify(shown), /qr-secret/);
    assert.throws(() => readPairOutput(null), /no pairing code/);
    assert.throws(
      () => readPairOutput('Pairing code: ABCD'),
      /no pairing code/
    );
  });
});

describe('codex kind and the fake codex', () => {
  /** @type {string} */
  let home;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'vespiary-codex-home-'));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('is experimental, standalone, and alerts once', () => {
    const kind = runnerKind('codex');

    assert.equal(kind.experimental, true);
    assert.equal(kind.shape, 'standalone');
    assert.equal(kind.repeatAlerts, false);
    assert.deepEqual(kindOptions('codex', {}), { launch: 'app-server' });
    assert.throws(() => kindOptions('codex', { launch: 'daemon' }), /invalid/);
  });

  it('starts the app-server with the hidden flag, which pair reaches', async () => {
    const args = /** @type {any} */ (runnerKind('codex')).slotArgs({
      pool: /** @type {any} */ ({}),
      manifest: /** @type {any} */ (null),
      options: kindOptions('codex', {}),
      slot: 1,
    });

    assert.deepEqual(args, [
      'app-server',
      '--remote-control',
      '--listen',
      'unix://',
    ]);

    const refused = await runFake(args, home);

    assert.equal(refused.code, 1, 'no ChatGPT login, no remote control');
    await writeFile(join(home, 'auth.json'), '{}');

    const server = spawn(process.execPath, [FAKE_CODEX, ...args], {
      env: { PATH: process.env.PATH ?? '', CODEX_HOME: home },
      stdio: 'ignore',
    });
    const socket = join(home, 'app-server-control', 'app-server-control.sock');

    await waitUntil(() => isAccessible(socket), { what: 'the control socket' });

    const paired = await runFake(['remote-control', 'pair', '--json'], home);

    assert.equal(paired.code, 0, paired.stderr);
    assert.equal(readPairOutput(paired.stdout).code, 'ABCD-EFGH');

    const exited = once(server, 'exit');

    server.kill('SIGINT');
    await exited;
  });

  it('uses the documented foreground mode, which pair cannot reach', async () => {
    const args = /** @type {any} */ (runnerKind('codex')).slotArgs({
      pool: /** @type {any} */ ({}),
      manifest: /** @type {any} */ (null),
      options: kindOptions('codex', { launch: 'foreground' }),
      slot: 1,
    });

    assert.deepEqual(args, ['remote-control', '--no-daemon', '--json']);
    await mkdir(home, { recursive: true });
    await writeFile(join(home, 'auth.json'), '{}');

    const paired = await runFake(['remote-control', 'pair', '--json'], home);

    assert.equal(paired.code, 1);

    const mixed = await runFake(
      ['remote-control', '--no-daemon', 'pair'],
      home
    );

    assert.equal(mixed.code, 2, 'Codex refuses --no-daemon with a subcommand');
  });
});
