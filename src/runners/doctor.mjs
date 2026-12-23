import { constants, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { isAccessible, pathExists, readTextFile } from '#core/fs.mjs';
import { runCommand } from '#core/process.mjs';

import { claudeKind } from './claude/kind.mjs';
import { codexDoctor } from './codex/doctor.mjs';
import { ORCHESTRATOR_UNIT, SLOT_UNIT } from './constants.mjs';
import {
  gradeInstall,
  markedCheck,
  NOT_NEEDED,
  withStatus,
} from './doctor-status.mjs';
import { githubInstallChecks, githubPoolChecks } from './github/doctor.mjs';
import { githubKind } from './github/kind.mjs';
import { findKind } from './kinds.mjs';
import { orchestratorOf, readManifest, runnerLayout } from './manifest.mjs';
import { RESET_MARK } from './slot-shell.mjs';

/** @import { Services } from '#services/types.d.ts' */
/**
 * @import {
 *   DoctorCheck,
 *   DoctorOptions,
 *   RunnerManifest,
 *   RunnerPool,
 * } from './types.d.ts'
 */

/**
 * The units need `SocketBind*` (249). The floor is 0.2.0's, 250: the units no
 * longer use `%d` (251), and Ubuntu 22.04, the common systemd 249 host, has a
 * polkit that ignores the rule anyway.
 */
const MIN_SYSTEMD = 250;

/**
 * polkit reads JavaScript rules from 0.106 on. Before that (Ubuntu 22.04 and
 * older) it ignores the rule, and only a grant on every unit would work.
 */
const MIN_POLKIT_MINOR = 106;

/**
 * The major version of the running systemd, from `systemctl --version`.
 *
 * @returns {Promise<number | null>} The version, or null when unknown
 */
const runningSystemd = async () => {
  const result = await runCommand('systemctl', ['--version'], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    timeoutMs: 5000,
  });
  const match = /systemd (\d+)/.exec(result.stdout);

  return match ? Number(match[1]) : null;
};

/**
 * Whether the running polkit reads JavaScript rules, from
 * `pkaction --version`: "0.105" does not, "0.120" and "124" do.
 *
 * @returns {Promise<boolean | null>} Whether it does, or null when unknown
 */
const runningPolkitRules = async () => {
  const result = await runCommand('pkaction', ['--version'], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    timeoutMs: 5000,
  });
  const match = /version (\d+)(?:\.(\d+))?/.exec(result.stdout);

  if (!match) {
    return null;
  }

  return Number(match[1]) > 0 || Number(match[2] ?? 0) >= MIN_POLKIT_MINOR;
};

/**
 * Whether the running systemd is built to apply the units' `SocketBind*` rules.
 * Without BPF, or without cgroup v2, it starts them all the same and only its
 * debug log says that the rules are missing. The manager is asked, since
 * `systemctl --version` is about the command.
 *
 * @returns {Promise<boolean | null>} Whether it is, or null when it does not
 * say
 */
const runningBindRules = async () => {
  const features = ['show', '--property=Features', '--value'];
  const result = await runCommand('systemctl', features, {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    timeoutMs: 5000,
  });
  const flag = /([+-])BPF_FRAMEWORK\b/.exec(result.stdout)?.[1];
  if (!flag) {
    return null;
  }
  const unified = await pathExists('/sys/fs/cgroup/cgroup.controllers');

  return flag === '+' && unified;
};

/**
 * Whether the rules that keep a slot from the daemon's port and from the health
 * port of another slot do anything on this host. Runners work without them, so
 * this only warns.
 *
 * @param {Pick<DoctorOptions, 'bindRules'>} [options] - A double for the look
 * at systemd
 * @returns {Promise<DoctorCheck>} The check, which never fails
 */
export const bindRulesCheck = async (options = {}) => {
  const applied = await (options.bindRules ?? runningBindRules)();
  const check = { name: 'port rules', ok: true };
  if (applied) {
    return {
      ...check,
      detail: 'systemd is built to apply SocketBindDeny= (not tried)',
    };
  }

  const known =
    applied === null
      ? 'does not say whether it applies SocketBindDeny=, so it may be that'
      : 'does not apply SocketBindDeny=, so';

  return {
    ...check,
    status: 'warn',
    detail: `systemd here ${known} nothing keeps what runs on a slot from listening on the daemon's port, or on the health port of a slot that is not running. It takes a systemd built with BPF, and cgroup v2: see docs/runners.md#requirements`,
  };
};

/**
 * What keeps this host from running the runner units: a systemd without
 * credentials or socket bind rules, or a polkit that ignores JavaScript
 * rules. The units would install but never start.
 *
 * @param {Pick<DoctorOptions, 'systemdVersion' | 'polkitRules'>} [options]
 * - Doubles for the version checks
 * @returns {Promise<DoctorCheck[]>} The two checks
 */
export const runnerHostChecks = async (options = {}) => {
  const version = await (options.systemdVersion ?? runningSystemd)();
  const rules = await (options.polkitRules ?? runningPolkitRules)();

  return [
    check('systemd', version !== null && version >= MIN_SYSTEMD, [
      `systemd ${version}`,
      `systemd ${version ?? 'unknown'}; runners need ${MIN_SYSTEMD} or later (Ubuntu 24.04, Debian 12)`,
    ]),
    check('polkit', rules === true, [
      'reads JavaScript rules',
      `polkit ${rules === null ? 'not found' : 'older than 0.106 ignores JavaScript rules'}; runners need 0.106 or later (Ubuntu 24.04, Debian 12)`,
    ]),
  ];
};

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
 * Whether an installed unit is there and current: one from before root
 * handed the units their credentials still has systemd read a file the
 * daemon writes as root (`LoadCredential=`, `EnvironmentFile=`).
 *
 * @param {string} unit - The unit's name
 * @param {string | null} text - What is installed, or null when nothing
 * @returns {DoctorCheck} The check
 */
const unitCheck = (unit, text) => {
  if (text === null) {
    return check(`unit ${unit}`, false, ['', 'missing']);
  }

  const current = text.includes('runner-credential');

  return {
    ...check(`unit ${unit}`, current, [
      'installed',
      'installed before root handed out its credentials: run sudo vespiary install runners again',
    ]),
    stale: !current,
  };
};

/**
 * Reads the install's manifest as a check.
 *
 * @param {string} path - The manifest
 * @returns {Promise<{ manifest: RunnerManifest | null, check: DoctorCheck }>}
 * The manifest and its check
 */
const manifestCheck = async path => {
  try {
    const manifest = await readManifest(path);

    return {
      manifest,
      check: check('install', manifest !== null, [
        `${manifest?.slots.length} Claude and ${manifest?.github?.slots.length ?? 0} GitHub slot(s) under ${manifest?.root}`,
        `no ${path}: run vespiary install runners as root`,
      ]),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return {
      manifest: null,
      check: { ...check('install', false, ['', message]), stale: true },
    };
  }
};

/**
 * The files the install wrote: binary, units, reset script, polkit rule,
 * hook, and the rootless Docker tools.
 *
 * @param {RunnerManifest} manifest - The install
 * @param {DoctorOptions} options - Where systemd and polkit keep them
 * @returns {Promise<DoctorCheck[]>} The checks
 */
const installChecks = async (manifest, options) => {
  const layout = runnerLayout(manifest);
  const systemdDir = options.systemdDir ?? '/etc/systemd/system';
  const rule =
    options.polkitRule ?? '/etc/polkit-1/rules.d/50-vespiary-runners.rules';
  const hook = join(layout.hooksDir, 'spawn-runner');
  const binary = await realpath(layout.binary).catch(() => null);
  const checks = [
    check('binary', binary !== null, [
      String(binary),
      `${layout.binary} is missing: vespiary install runners --binary`,
    ]),
  ];

  for (const unit of [
    `${ORCHESTRATOR_UNIT}@.service`,
    `${SLOT_UNIT}@.service`,
  ]) {
    const text = await readTextFile(join(systemdDir, unit));

    checks.push(unitCheck(unit, text));
  }

  const reset = await readTextFile(layout.resetScript);

  checks.push(
    markedCheck('session reset', reset, {
      mark: RESET_MARK,
      old: 'written by an earlier version',
      again: 'vespiary install runners',
    })
  );

  const ruled = await isAccessible(rule);
  const hooked = await isAccessible(hook, constants.X_OK);
  const docker = await isAccessible(
    '/usr/bin/dockerd-rootless.sh',
    constants.X_OK
  );

  checks.push(
    check('polkit rule', ruled, [rule, `${rule} is missing`]),
    check('spawn hook', hooked, [hook, `${hook} is missing or not executable`]),
    check('rootless docker', docker, [
      'dockerd-rootless.sh found',
      'install docker-ce-rootless-extras and uidmap for containers in sessions',
    ])
  );

  return checks;
};

/**
 * A pool's secret file and, when it should run, its orchestrator's health.
 *
 * @param {RunnerManifest} manifest - The install
 * @param {RunnerPool} pool - The pool
 * @param {DoctorOptions} options - The probe
 * @returns {Promise<DoctorCheck[]>} The checks
 */
const poolChecks = async (manifest, pool, options) => {
  const file = runnerLayout(manifest).secretFile(pool.kind);
  const secret = await stat(file).catch(() => null);
  const written = secret !== null && (secret.mode & 0o077) === 0;
  const checks = [
    pool.hasSecret
      ? check(`pool ${pool.name} secret`, written, [
          'written for the orchestrator, mode 0600',
          'not written yet, or readable by others',
        ])
      : check(`pool ${pool.name} secret`, false, [
          '',
          `none set: vespiary runners set ${pool.name} --secret @file`,
        ]),
  ];

  if (pool.desired !== 'running') {
    return checks;
  }

  const port = orchestratorOf(manifest).healthPort;
  const probe = await options.probe(port);

  checks.push(
    check(
      `pool ${pool.name} health`,
      probe.ok && probe.body?.connected !== false,
      [
        `connected: ${String(probe.body?.connected ?? 'unknown')}`,
        `127.0.0.1:${port}: ${probe.error ?? 'not connected to claude.ai'}`,
      ]
    )
  );

  return checks;
};

/**
 * One pool's checks, by its kind.
 *
 * @param {Services} services - The service layer
 * @param {{ manifest: RunnerManifest, pool: RunnerPool,
 * options: DoctorOptions }} target - The install, the pool and the options
 * @returns {Promise<DoctorCheck[]>} The checks
 */
const checksOf = async (services, { manifest, pool, options }) => {
  if (pool.kind !== githubKind.id) {
    const checks = await poolChecks(manifest, pool, options);

    return checks;
  }

  if (!options.github || !options.host) {
    return [];
  }

  const checks = await githubPoolChecks(services, {
    manifest,
    pool,
    github: options.github,
    host: options.host,
  });

  return checks;
};

/**
 * This node's pools of one kind.
 *
 * @param {RunnerPool[]} pools - This node's pools
 * @param {string} kind - The kind
 * @returns {RunnerPool[]} Its pools
 */
const poolsOf = (pools, kind) => pools.filter(pool => pool.kind === kind);

/**
 * The pools of a kind this Vespiary does not know, which its reconciler
 * leaves alone.
 *
 * @param {RunnerPool[]} pools - This node's pools
 * @returns {DoctorCheck[]} One failed check per such pool
 */
const unknownKindChecks = pools =>
  pools
    .filter(pool => findKind(pool.kind) === null)
    .map(pool =>
      check(`pool ${pool.name}`, false, [
        '',
        `kind ${pool.kind} is unknown to this Vespiary, which leaves the pool alone: update Vespiary on this node, or remove the pool`,
      ])
    );

/**
 * The checks of the host itself, graded by the pools on it. The port rules stay
 * a warning when a pool runs, and are a note where there is none.
 *
 * @param {DoctorOptions} options - Doubles for the version checks
 * @param {RunnerPool[]} pools - This node's pools
 * @returns {Promise<DoctorCheck[]>} The checks
 */
const gradedHost = async (options, pools) => {
  const found = await runnerHostChecks(options);
  const rules = await bindRulesCheck(options);
  const note = rules.status === 'warn' && pools.length === 0;

  return [
    ...gradeInstall(found, pools),
    note
      ? { ...rules, status: 'info', detail: `${rules.detail}; ${NOT_NEEDED}` }
      : rules,
  ];
};

/**
 * Checks what this node needs for its runner pools: the install, the
 * binary, the units, the polkit rule, the secret files and health. A
 * missing part is a note when no pool here needs it, a warning while the
 * pools that do are stopped, and a failure once one should run. It never
 * runs the vendor binary; the vendor's own `doctor` is an interactive
 * session for an admin to run.
 *
 * @param {Services} services - The service layer
 * @param {string} nodeId - This node
 * @param {DoctorOptions} options - Where to look, and the health probe
 * @returns {Promise<{ checks: DoctorCheck[], ok: boolean }>} The checks,
 * each with its status, and whether none failed
 */
export const runnerDoctor = async (services, nodeId, options) => {
  const settings = await services.settings.get('runners');
  const pools = await services.runners.listPools({ nodeId });
  const codexPools = pools.filter(
    pool => findKind(pool.kind)?.manifest === 'own'
  );
  const installPools = pools.filter(
    pool => findKind(pool.kind)?.manifest === 'shared'
  );
  const knownPools = [...codexPools, ...installPools];
  const codexUsed = codexPools.length > 0 || settings.codex.enabled;
  const read = await manifestCheck(settings.manifest);
  const host = await gradedHost(options, knownPools);
  const [install] = gradeInstall([read.check], installPools);
  // A node with only Codex instances needs no Claude or GitHub install.
  const claudeUsed = read.manifest !== null || installPools.length > 0;
  /** @type {DoctorCheck[]} */
  const checks = [];

  if (claudeUsed || !codexUsed) {
    checks.push(
      read.manifest === null && install.status === 'info'
        ? { ...install, detail: `not installed: ${NOT_NEEDED}` }
        : install
    );
  }

  checks.push(...host);

  if (read.manifest) {
    const manifest = read.manifest;

    if (manifest.kinds.includes(claudeKind.id)) {
      const installed = await installChecks(manifest, options);

      checks.push(...gradeInstall(installed, poolsOf(pools, claudeKind.id)));
    }

    const githubPools = poolsOf(pools, githubKind.id);

    if (manifest.kinds.includes(githubKind.id) || githubPools.length > 0) {
      const installed = await githubInstallChecks(manifest, {
        systemdDir: options.systemdDir ?? '/etc/systemd/system',
      });

      checks.push(...gradeInstall(installed, githubPools));
    }

    for (const pool of installPools) {
      const found = await checksOf(services, { manifest, pool, options });

      checks.push(...found);
    }
  }

  if (codexUsed) {
    const withSlots = [];

    for (const pool of codexPools) {
      const slots = await services.runners.listSlots(pool.id);

      withSlots.push({ pool, slots });
    }

    const codex = await codexDoctor(settings.codex, withSlots, {
      systemdDir: options.systemdDir,
    });

    checks.push(...codex);
  }

  checks.push(...unknownKindChecks(pools));

  const graded = checks.map(withStatus);

  return { checks: graded, ok: graded.every(item => item.ok) };
};
