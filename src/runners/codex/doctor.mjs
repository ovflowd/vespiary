import { realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { isAccessible, readTextFile } from '#core/fs.mjs';

import { gradeInstall, NOT_NEEDED } from '../doctor-status.mjs';
import { kindOptions } from '../kinds.mjs';
import {
  CODEX_LOGIN_UNIT,
  CODEX_PAIR_UNIT,
  CODEX_RESET_UNIT,
  CODEX_UNIT,
} from './constants.mjs';
import { CODEX_POLKIT_RULE } from './install.mjs';
import { codexLayout, readCodexManifest } from './manifest.mjs';

/** @import { CodexManifest, DoctorCheck, RunnerPool } from '../types.d.ts' */

/**
 * A check whose detail depends on the outcome.
 *
 * @param {string} name - What was checked
 * @param {boolean} ok - Whether it passed
 * @param {[string, string]} details - What to say when it passed, and when
 * not
 * @returns {DoctorCheck} The check
 */
const check = (name, ok, [passed, failed]) => ({
  name,
  ok,
  detail: ok ? passed : failed,
});

/**
 * Reads the Codex manifest as a check.
 *
 * @param {string} path - The manifest
 * @returns {Promise<{ manifest: CodexManifest | null, check: DoctorCheck }>}
 * The manifest and its check
 */
const manifestCheck = async path => {
  try {
    const manifest = await readCodexManifest(path);

    return {
      manifest,
      check: check('codex install', manifest !== null, [
        `${manifest?.instances.length} instance(s) under ${manifest?.root}`,
        `no ${path}: run vespiary install runners --kind codex as root`,
      ]),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return {
      manifest: null,
      check: { ...check('codex install', false, ['', message]), stale: true },
    };
  }
};

/**
 * Whether the server unit is there and current: one from before root
 * handed it its MCP token has systemd read the daemon's files as root
 * (`EnvironmentFile=`).
 *
 * @param {string | null} text - What is installed, or null when nothing
 * @returns {DoctorCheck} The check
 */
const serverUnitCheck = text => {
  const name = `unit ${CODEX_UNIT}@.service`;

  if (text === null) {
    return check(name, false, ['', 'missing']);
  }

  const current = text.includes('codex-credential');

  return {
    ...check(name, current, [
      'installed',
      'installed before root handed out its MCP token: run sudo vespiary install runners --kind codex again',
    ]),
    stale: !current,
  };
};

/**
 * Whether the directory systemd writes pairing codes and sign-ins to is
 * root's, as the current install makes it.
 *
 * @param {string} dir - The directory
 * @returns {Promise<DoctorCheck>} The check
 */
const outputCheck = async dir => {
  const again = 'run sudo vespiary install runners --kind codex again';
  const info = await stat(dir).catch(() => null);
  const own = info !== null && info.uid === process.getuid?.();

  return {
    ...check('codex output', info !== null && !own, [
      "its directory is not the daemon's",
      info === null
        ? `${dir} is missing: ${again}`
        : `${dir} was made by an earlier version: ${again}`,
    ]),
    stale: own,
  };
};

/**
 * The binary, units, output directory and polkit rule the Codex install
 * wrote.
 *
 * @param {CodexManifest} manifest - The install
 * @param {{ systemdDir?: string, polkitRule?: string }} where - Where
 * systemd and polkit keep them
 * @returns {Promise<DoctorCheck[]>} The checks
 */
const installChecks = async (manifest, where) => {
  const layout = codexLayout(manifest);
  const systemdDir = where.systemdDir ?? '/etc/systemd/system';
  const rule = where.polkitRule ?? CODEX_POLKIT_RULE;
  const binary = await realpath(layout.binary).catch(() => null);
  const checks = [
    check('codex binary', binary !== null, [
      String(binary),
      `${layout.binary} is missing: vespiary install runners --kind codex --binary`,
    ]),
  ];

  const server = await readTextFile(join(systemdDir, `${CODEX_UNIT}@.service`));

  checks.push(serverUnitCheck(server));

  for (const unit of [CODEX_PAIR_UNIT, CODEX_LOGIN_UNIT, CODEX_RESET_UNIT]) {
    const present = await isAccessible(join(systemdDir, `${unit}@.service`));

    checks.push(
      check(`unit ${unit}@.service`, present, ['installed', 'missing'])
    );
  }

  const ruled = await isAccessible(rule);
  const output = await outputCheck(layout.outDir);

  checks.push(
    check('codex polkit rule', ruled, [rule, `${rule} is missing`]),
    output
  );

  return checks;
};

/**
 * What each Codex pool depends on that Vespiary cannot vouch for: the
 * hidden flag of its launch, and each instance's sign-in.
 *
 * @param {RunnerPool} pool - The pool
 * @param {{ n: number, status: { signedIn?: boolean | null } }[]} slots - Its
 * instances
 * @returns {DoctorCheck[]} The checks
 */
const poolChecks = (pool, slots) => {
  const { launch } = kindOptions('codex', pool.options);
  const unsigned = slots
    .filter(slot => slot.n <= pool.instances && !slot.status.signedIn)
    .map(slot => `${pool.name}/${slot.n}`);

  return [
    check(`pool ${pool.name} launch`, true, [
      launch === 'foreground'
        ? 'foreground: supported by Codex, but pairing from Vespiary and draining do not work'
        : "app-server: relies on Codex's hidden --remote-control flag, which a release may change",
      '',
    ]),
    check(`pool ${pool.name} sign-in`, unsigned.length === 0, [
      'every instance signed in through Vespiary',
      `no sign-in seen for ${unsigned.join(', ')}: vespiary runners login <pool>/<n>`,
    ]),
  ];
};

/**
 * Checks what this node needs for Codex runners: the setting, the install
 * and each pool's sign-ins. What is missing fails only once a pool should
 * run. Never runs Codex.
 *
 * @param {{ enabled: boolean, manifest: string }} settings - The
 * `runners.codex` settings
 * @param {{ pool: RunnerPool, slots: { n: number,
 * status: { signedIn?: boolean | null } }[] }[]} pools - This node's Codex
 * pools and their instances
 * @param {{ systemdDir?: string, polkitRule?: string }} [where] - Where
 * systemd and polkit keep their files
 * @returns {Promise<DoctorCheck[]>} The checks
 */
export const codexDoctor = async (settings, pools, where = {}) => {
  const read = await manifestCheck(settings.manifest);
  const needing = pools.map(entry => entry.pool);
  const [enabled, install] = gradeInstall(
    [
      check('codex enabled', settings.enabled, [
        'runners.codex.enabled is on (experimental)',
        'runners.codex.enabled is off: no Codex instance runs',
      ]),
      read.check,
    ],
    needing
  );
  const checks = [
    enabled,
    read.manifest === null && install.status === 'info'
      ? { ...install, detail: `not installed: ${NOT_NEEDED}` }
      : install,
  ];

  if (read.manifest) {
    const installed = await installChecks(read.manifest, where);

    checks.push(...gradeInstall(installed, needing));
  }

  for (const { pool, slots } of pools) {
    checks.push(...poolChecks(pool, slots));
  }

  return checks;
};
