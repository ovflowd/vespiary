import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { isAccessible } from '#core/fs.mjs';
import { TEST_NODE_ID } from '#test/constants.mjs';
import { createTestServices } from '#test/services.mjs';

import { renderOrchestratorUnit, renderResetScript } from '../claude/units.mjs';
import { bindRulesCheck, runnerDoctor, runnerHostChecks } from '../doctor.mjs';
import { installManifest, installOptions } from '../install-options.mjs';
import { runnerLayout } from '../manifest.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

/**
 * The host checks with fixed versions.
 *
 * @param {number | null} systemd - The systemd version
 * @param {boolean | null} rules - Whether polkit reads JavaScript rules
 * @returns {Promise<Record<string, boolean>>} Each check's outcome by name
 */
const hostWith = async (systemd, rules) => {
  const checks = await runnerHostChecks({
    systemdVersion: async () => systemd,
    polkitRules: async () => rules,
  });

  return Object.fromEntries(checks.map(item => [item.name, item.ok]));
};

describe('runner host checks', () => {
  it('passes Ubuntu 24.04: systemd 255, polkit 124', async () => {
    const checks = await hostWith(255, true);
    assert.deepEqual(checks, { systemd: true, polkit: true });
  });

  it('refuses Ubuntu 20.04: systemd 245, polkit 0.105', async () => {
    const checks = await hostWith(245, false);
    assert.deepEqual(checks, {
      systemd: false,
      polkit: false,
    });
  });

  it('refuses Ubuntu 22.04: systemd 249, polkit 0.105', async () => {
    const checks = await hostWith(249, false);
    assert.deepEqual(checks, {
      systemd: false,
      polkit: false,
    });
  });

  it('refuses systemd 249, below the floor', async () => {
    const checks = await hostWith(249, true);
    assert.deepEqual(checks, { systemd: false, polkit: true });
  });

  it('passes systemd 250, the floor: no unit uses `%d` (251) any more', async () => {
    const checks = await hostWith(250, true);
    assert.deepEqual(checks, { systemd: true, polkit: true });
  });

  it('refuses a host where neither version can be read', async () => {
    const checks = await hostWith(null, null);
    assert.deepEqual(checks, {
      systemd: false,
      polkit: false,
    });
  });
});

describe('the port rules of the runner units', () => {
  it('warns where systemd leaves them out, and never fails for it', async () => {
    for (const [applied, status, detail] of /** @type {const} */ ([
      [
        true,
        undefined,
        /^systemd is built to apply SocketBindDeny= \(not tried\)$/,
      ],
      [
        false,
        'warn',
        /^systemd here does not apply SocketBindDeny=, so nothing /,
      ],
      [
        null,
        'warn',
        /^systemd here does not say .*, so it may be that nothing /,
      ],
    ])) {
      const check = await bindRulesCheck({ bindRules: async () => applied });
      assert.equal(check.ok, true, String(applied));
      assert.equal(check.status, status, String(applied));
      assert.match(check.detail, detail);
    }
  });

  it('goes by how the running systemd was built, not by its version', async t => {
    const bin = await mkdtemp(join(tmpdir(), 'vespiary-systemctl-'));
    const { PATH } = process.env;
    t.after(async () => {
      process.env.PATH = PATH;
      await rm(bin, { recursive: true, force: true });
    });
    process.env.PATH = `${bin}:${PATH}`;
    const unified = await isAccessible('/sys/fs/cgroup/cgroup.controllers');
    // What the command was built with is another question.
    const command = '+PAM +BPF_FRAMEWORK';
    const without = /^systemd here does not apply /;
    for (const [flags, expected] of /** @type {const} */ ([
      ['+PAM -BPF_FRAMEWORK +UTMP', without],
      ['+PAM +BPF_FRAMEWORK +UTMP', unified ? /^systemd is built / : without],
      ['+PAM +UTMP', /^systemd here does not say /],
    ])) {
      await writeFile(
        join(bin, 'systemctl'),
        `#!/bin/sh\nif [ "$1" = show ]; then echo '${flags}'; else echo '${command}'; fi\n`,
        { mode: 0o755 }
      );
      const { detail } = await bindRulesCheck();
      assert.match(detail, expected, flags);
    }
  });
});

describe('runner doctor install checks', () => {
  /** @type {TestServices} */
  let t;
  /** @type {string} */
  let dir;

  beforeEach(async () => {
    t = await createTestServices();
    await t.services.nodes.register({
      id: TEST_NODE_ID,
      name: 'test',
      role: 'standalone',
      version: '0.0.0',
    });
    dir = await mkdtemp(join(tmpdir(), 'vespiary-runner-doctor-'));
    const options = installOptions({
      instances: 1,
      root: join(dir, 'root'),
      vespiaryHome: join(dir, 'home'),
    });
    const manifest = installManifest(options);
    const path = join(dir, 'runners.json');
    await writeFile(path, JSON.stringify(manifest));
    await t.services.settings.update('runners', { manifest: path });
    await writeFile(
      join(dir, 'vespiary-runner-orchestrator@.service'),
      renderOrchestratorUnit(manifest)
    );
    await writeFile(
      join(dir, 'vespiary-runner@.service'),
      '[Service]\nLoadCredential=work-order:/x\nEnvironmentFile=/y\n'
    );
  });

  afterEach(async () => {
    await t.cleanup();
    await rm(dir, { recursive: true, force: true });
  });

  it('says which Claude units still have systemd read daemon-written files as root', async () => {
    await t.services.runners.addPool({
      node: TEST_NODE_ID,
      kind: 'claude',
      name: 'test',
      instances: 1,
      secret: 'environment-secret-value',
    });
    await t.services.runners.setDesired('test', { desired: 'running' });
    const result = await runnerDoctor(t.services, TEST_NODE_ID, {
      probe: async () => ({ ok: false, body: null, error: 'none' }),
      systemdVersion: async () => 255,
      polkitRules: async () => true,
      systemdDir: dir,
      polkitRule: join(dir, 'missing.rules'),
    });
    const units = Object.fromEntries(
      result.checks
        .filter(check => check.name.startsWith('unit '))
        .map(check => [check.name, check])
    );

    assert.equal(units['unit vespiary-runner-orchestrator@.service']?.ok, true);
    assert.equal(units['unit vespiary-runner@.service']?.ok, false);
    assert.match(
      units['unit vespiary-runner@.service']?.detail ?? '',
      /run sudo vespiary install runners again/
    );
  });

  it('names a reset script of an earlier version until it is installed again', async () => {
    const options = installOptions({
      instances: 1,
      root: join(dir, 'root'),
      vespiaryHome: join(dir, 'home'),
    });
    const script = runnerLayout(options).resetScript;

    /** @returns {Promise<any>} The script's check */
    const resetCheck = async () => {
      const result = await runnerDoctor(t.services, TEST_NODE_ID, {
        probe: async () => ({ ok: false, body: null, error: 'none' }),
        systemdVersion: async () => 255,
        polkitRules: async () => true,
        systemdDir: dir,
        polkitRule: join(dir, 'missing.rules'),
      });

      return result.checks.find(check => check.name === 'session reset');
    };

    await mkdir(dirname(script), { recursive: true });
    await writeFile(script, '#!/bin/bash\ncp -rT -- skel "$home"\nexit 0\n');

    const old = await resetCheck();
    assert.equal(old?.status, 'warn');
    assert.match(old?.detail, /run sudo vespiary install runners again/);

    await writeFile(
      script,
      renderResetScript(installManifest(options), 'vespiary')
    );
    const current = await resetCheck();
    assert.equal(current?.status, 'ok');
  });

  it('keeps a stale Claude unit a warning when no pool needs it', async () => {
    const result = await runnerDoctor(t.services, TEST_NODE_ID, {
      probe: async () => ({ ok: false, body: null, error: 'none' }),
      systemdVersion: async () => 255,
      polkitRules: async () => true,
      systemdDir: dir,
      polkitRule: join(dir, 'missing.rules'),
    });
    const checks = Object.fromEntries(
      result.checks.map(check => [check.name, check])
    );
    const unit = checks['unit vespiary-runner@.service'];

    assert.equal(unit?.status, 'warn');
    assert.doesNotMatch(unit?.detail ?? '', /only needed/);
    assert.equal('stale' in (unit ?? {}), false);
    assert.equal(checks['polkit rule']?.status, 'info');
  });
});

describe('runner doctor on a node by its pools', () => {
  /** @type {TestServices} */
  let t;
  /** @type {string} */
  let dir;

  beforeEach(async () => {
    t = await createTestServices();
    await t.services.nodes.register({
      id: TEST_NODE_ID,
      name: 'test',
      role: 'standalone',
      version: '0.0.0',
    });
    dir = await mkdtemp(join(tmpdir(), 'vespiary-runner-need-'));
    await t.services.settings.update('runners', {
      manifest: join(dir, 'missing.json'),
    });
  });

  afterEach(async () => {
    await t.cleanup();
    await rm(dir, { recursive: true, force: true });
  });

  /**
   * Runs the doctor on a node with no install and an old systemd.
   *
   * @returns {Promise<{ ok: boolean, checks: Record<string, any> }>} Whether
   * nothing failed, and the checks by name
   */
  const doctor = async () => {
    const result = await runnerDoctor(t.services, TEST_NODE_ID, {
      probe: async () => ({ ok: false, body: null, error: 'none' }),
      systemdVersion: async () => 249,
      polkitRules: async () => true,
      bindRules: async () => false,
      systemdDir: dir,
    });

    return {
      ok: result.ok,
      checks: Object.fromEntries(result.checks.map(item => [item.name, item])),
    };
  };

  /**
   * Adds a Claude pool on this node.
   *
   * @returns {Promise<void>}
   */
  const addPool = async () => {
    await t.services.runners.addPool({
      node: TEST_NODE_ID,
      kind: 'claude',
      name: 'test',
      instances: 1,
      secret: 'environment-secret-value',
    });
  };

  it('keeps an unreadable manifest a warning, with its error', async () => {
    const path = join(dir, 'broken.json');

    await writeFile(path, '{');
    await t.services.settings.update('runners', { manifest: path });
    const { checks } = await doctor();

    assert.equal(checks.install?.status, 'warn');
    assert.doesNotMatch(checks.install?.detail ?? '', /not installed/);
  });

  it('notes a missing install when no pool targets this node', async () => {
    const { ok, checks } = await doctor();

    assert.equal(ok, true);
    assert.equal(checks.install?.status, 'info');
    assert.equal(checks.install?.ok, true);
    assert.equal(
      checks.install?.detail,
      'not installed: only needed to run pools on this node'
    );
    assert.equal(checks.systemd?.status, 'info');
    assert.equal(checks['port rules']?.status, 'info');
    assert.equal(checks.polkit?.status, 'ok');
  });

  it('warns while the pool that needs the install is stopped', async () => {
    await addPool();
    const { ok, checks } = await doctor();

    assert.equal(ok, true);
    assert.equal(checks.install?.status, 'warn');
    assert.match(checks.install?.detail ?? '', /vespiary install runners/);
    assert.equal(checks.systemd?.status, 'warn');
  });

  it('fails once a pool should run and cannot start', async () => {
    await addPool();
    await t.services.runners.setDesired('test', { desired: 'running' });
    const { ok, checks } = await doctor();

    assert.equal(ok, false);
    assert.equal(checks.install?.status, 'fail');
    assert.equal(checks.install?.ok, false);
    assert.equal(checks.systemd?.status, 'fail');
    // Runners work without them, so they never fail a doctor.
    assert.equal(checks['port rules']?.status, 'warn');
    assert.equal(checks['port rules']?.ok, true);
  });
});
