import { join } from 'node:path';

import {
  renderRunnerCredential,
  renderRunnerRun,
} from '#runners/claude/scripts.mjs';
import {
  DOCKERD_USER_UNIT,
  renderDockerdUserUnit,
  renderOrchestratorUnit,
  renderPolkitRule,
  renderResetScript,
  renderSlice,
  renderSlotDropIn,
  renderSlotUnit,
  renderSpawnHook,
  renderUserSliceDropIn,
  SLOTS_GROUP,
} from '#runners/claude/units.mjs';
import {
  ORCHESTRATOR_UNIT,
  RUNNERS_SLICE,
  SLOT_UNIT,
  SUBID_COUNT,
  SUBID_START,
} from '#runners/constants.mjs';
import { orchestratorOf, runnerLayout } from '#runners/manifest.mjs';

/** @import { InstallOptions, InstallStep, RunnerManifest } from '#runners/types.d.ts' */

const SYSTEMD_DIR = '/etc/systemd/system';

const MANIFEST = '/etc/vespiary/runners.json';

const NOLOGIN = '/usr/sbin/nologin';

/**
 * A step that runs a command unless a check command succeeds first.
 *
 * @param {string} why - What it is for
 * @param {string[]} argv - The command
 * @returns {InstallStep} The step
 */
export const run = (why, argv) => ({ kind: 'run', argv, why });

/**
 * A step that creates a directory with an owner and a mode.
 *
 * @param {string} path - The directory
 * @param {string} owner - Its owner
 * @param {string} group - Its group
 * @param {number} mode - Its mode
 * @returns {InstallStep} The step
 */
const dir = (path, owner, group, mode) => ({
  kind: 'dir',
  path,
  owner,
  group,
  mode,
});

/**
 * A step that writes a root-owned file.
 *
 * @param {string} path - The file
 * @param {string} content - Its contents
 * @param {number} [mode] - Its mode
 * @returns {InstallStep} The step
 */
const file = (path, content, mode = 0o644) => ({
  kind: 'write',
  path,
  content,
  mode,
});

/**
 * The users: the orchestrator's, and one per slot with subordinate ids for
 * rootless Docker, linger, and no cron or at.
 *
 * @param {RunnerManifest} manifest - The install
 * @returns {InstallStep[]} The steps
 */
export const userSteps = manifest => {
  const layout = runnerLayout(manifest);
  /** @type {InstallStep[]} */
  const steps = [
    run('the group of slot users, for their rootless Docker', [
      'groupadd',
      '--force',
      '--system',
      SLOTS_GROUP,
    ]),
    run('the orchestrator user, the only one that reads the secret', [
      'useradd',
      '--system',
      '--uid',
      String(orchestratorOf(manifest).uid),
      '--user-group',
      '--home-dir',
      '/nonexistent',
      '--no-create-home',
      '--shell',
      NOLOGIN,
      orchestratorOf(manifest).user,
    ]),
  ];

  for (const slot of manifest.slots) {
    const first = SUBID_START + (slot.n - 1) * SUBID_COUNT;
    const range = `${first}-${first + SUBID_COUNT - 1}`;

    steps.push(
      run(`slot ${slot.n}'s user`, [
        'useradd',
        '--system',
        '--uid',
        String(slot.uid),
        '--user-group',
        '--groups',
        SLOTS_GROUP,
        '--home-dir',
        layout.slotHome(slot.n),
        '--no-create-home',
        '--shell',
        '/bin/bash',
        slot.user,
      ]),
      run(`slot ${slot.n}'s subordinate ids, apart from every other user`, [
        'usermod',
        '--add-subuids',
        range,
        '--add-subgids',
        range,
        slot.user,
      ]),
      run(`slot ${slot.n}'s user manager runs without a login`, [
        'loginctl',
        'enable-linger',
        slot.user,
      ])
    );
  }

  return steps;
};

/**
 * The directories, with owners that keep the work orders and each slot's
 * MCP token apart. Each is made in a directory of root's. The daemon makes
 * its own below its home.
 *
 * @param {RunnerManifest} manifest - The install
 * @param {InstallOptions} options - The install
 * @returns {InstallStep[]} The steps
 */
export const dirSteps = (manifest, options) => {
  const layout = runnerLayout(manifest);
  const orch = orchestratorOf(manifest).user;
  const daemon = options.vespiaryUser;

  return [
    dir(layout.root, 'root', 'root', 0o755),
    dir(layout.binDir, 'root', 'root', 0o755),
    dir(layout.hooksDir, 'root', 'root', 0o755),
    dir(layout.skeleton, 'root', 'root', 0o755),
    dir(join(layout.root, 'home'), 'root', 'root', 0o755),
    dir(join(layout.root, 'work'), 'root', 'root', 0o755),
    dir(join(layout.root, 'config'), 'root', 'root', 0o755),
    dir(layout.logsDir, 'root', daemon, 0o750),
    dir(layout.ordersDir, orch, orch, 0o700),
    // setgid: files the daemon writes take the reader's group.
    dir(layout.orchestratorDir, daemon, orch, 0o2750),
    ...manifest.slots.map(slot =>
      dir(layout.slotConfig(slot.n), daemon, slot.user, 0o2750)
    ),
  ];
};

/**
 * The units, drop-ins, polkit rule, hook, reset script, and the scripts
 * that hand the units their credentials and flags.
 *
 * @param {RunnerManifest} manifest - The install
 * @param {InstallOptions} options - The install
 * @returns {InstallStep[]} The steps
 */
export const fileSteps = (manifest, options) => {
  const layout = runnerLayout(manifest);
  const last = manifest.slots.at(-1)?.healthPort ?? options.healthPort;
  const ports = {
    portRange: `${options.healthPort}-${last}`,
    daemonPort: manifest.daemonPort,
  };

  return [
    file(
      join(SYSTEMD_DIR, `${ORCHESTRATOR_UNIT}@.service`),
      renderOrchestratorUnit(manifest)
    ),
    file(
      join(SYSTEMD_DIR, `${SLOT_UNIT}@.service`),
      renderSlotUnit(manifest, options)
    ),
    file(join(SYSTEMD_DIR, RUNNERS_SLICE), renderSlice()),
    ...manifest.slots.flatMap(slot => [
      file(
        join(SYSTEMD_DIR, `${SLOT_UNIT}@${slot.n}.service.d`, 'slot.conf'),
        renderSlotDropIn(slot, ports)
      ),
      file(
        join(SYSTEMD_DIR, `user-${slot.uid}.slice.d`, 'vespiary-runner.conf'),
        renderUserSliceDropIn(options, ports)
      ),
    ]),
    file(join('/etc/systemd/user', DOCKERD_USER_UNIT), renderDockerdUserUnit()),
    file(
      '/etc/polkit-1/rules.d/50-vespiary-runners.rules',
      renderPolkitRule(manifest, options.vespiaryUser)
    ),
    file(
      join(layout.hooksDir, 'spawn-runner'),
      renderSpawnHook(manifest),
      0o755
    ),
    file(
      layout.resetScript,
      renderResetScript(manifest, options.vespiaryUser),
      0o755
    ),
    file(
      join(layout.binDir, 'runner-credential'),
      renderRunnerCredential(manifest, options.vespiaryUser),
      0o755
    ),
    file(join(layout.binDir, 'runner-run'), renderRunnerRun(manifest), 0o755),
    file(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`),
  ];
};
