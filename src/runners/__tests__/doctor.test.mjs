import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { TEST_NODE_ID } from '#test/constants.mjs';
import { createTestServices } from '#test/services.mjs';

import { runnerDoctor, runnerHostChecks } from '../doctor.mjs';
import { installManifest, installOptions } from '../install.mjs';
import { renderOrchestratorUnit } from '../units.mjs';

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

describe('runner doctor install checks', () => {
  /** @type {TestServices} */
  let t;
  /** @type {string} */
  let dir;

  beforeEach(async () => {
    t = await createTestServices();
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
});
