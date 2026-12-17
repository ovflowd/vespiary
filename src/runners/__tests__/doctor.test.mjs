import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { runnerHostChecks } from '../doctor.mjs';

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

  it('refuses systemd 250, which fails the units on %d', async () => {
    const checks = await hostWith(250, true);
    assert.deepEqual(checks, { systemd: false, polkit: true });
  });

  it('passes systemd 251, the first with %d', async () => {
    const checks = await hostWith(251, true);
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
