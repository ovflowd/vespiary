import { appendFile, chmod, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { invalid, unavailable } from '#core/errors.mjs';
import { readTextFile, writeFileAtomic } from '#core/fs.mjs';
import { commandFailure, minimalEnv, runCommand } from '#core/process.mjs';

import { renderRunnerCredential, renderRunnerRun } from './claude/scripts.mjs';
import {
  DEFAULT_DAEMON_PORT,
  DEFAULT_FIRST_UID,
  DEFAULT_HEALTH_PORT,
  DEFAULT_RUNNERS_ROOT,
  MAX_SLOTS,
  ORCHESTRATOR_UNIT,
  ORCHESTRATOR_USER,
  RUNNERS_SLICE,
  SLOT_UNIT,
  SLOT_USER_PREFIX,
  SUBID_COUNT,
  SUBID_START,
} from './constants.mjs';
import { orchestratorOf, runnerLayout } from './manifest.mjs';
import { requireOwnDir } from './own-dir.mjs';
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
} from './units.mjs';

/** @import { InstallOptions, InstallStep, RunnerManifest } from './types.d.ts' */

const SYSTEMD_DIR = '/etc/systemd/system';
const MANIFEST = '/etc/vespiary/runners.json';
const NOLOGIN = '/usr/sbin/nologin';

/** How long one install command may take (rootless Docker setup pulls). */
const STEP_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Fills in the install's defaults and checks them.
 *
 * @param {Partial<InstallOptions>} options - What the admin gave
 * @returns {InstallOptions} The options
 */
export const installOptions = options => {
  const resolved = {
    instances: options.instances ?? 1,
    root: options.root ?? DEFAULT_RUNNERS_ROOT,
    vespiaryHome: options.vespiaryHome ?? '/var/lib/vespiary',
    vespiaryUser: options.vespiaryUser ?? 'vespiary',
    healthPort: options.healthPort ?? DEFAULT_HEALTH_PORT,
    daemonPort: options.daemonPort ?? DEFAULT_DAEMON_PORT,
    firstUid: options.firstUid ?? DEFAULT_FIRST_UID,
    memoryMax: options.memoryMax ?? '4G',
    cpuQuota: options.cpuQuota ?? '200%',
    binary: options.binary ?? '/usr/local/bin/claude',
    kinds: options.kinds ?? ['claude'],
  };

  checkInstallOptions(resolved);

  return resolved;
};

/**
 * Refuses options that would render a broken or unsafe unit.
 *
 * @param {InstallOptions} resolved - The options
 * @returns {void}
 */
const checkInstallOptions = resolved => {
  if (resolved.instances < 1 || resolved.instances > MAX_SLOTS) {
    throw invalid(`--instances must be 1 to ${MAX_SLOTS}`);
  }

  for (const path of [resolved.root, resolved.vespiaryHome, resolved.binary]) {
    if (!/^\/[\w./-]+$/.test(path)) {
      throw invalid(`${path} is not a plain absolute path`);
    }
  }

  // It is written into root's scripts and the polkit rule.
  if (!/^[a-z_][\w-]{0,31}$/.test(resolved.vespiaryUser)) {
    throw invalid(`${resolved.vespiaryUser} is not a user name`);
  }

  if (!/^\d+[KMGT]?$/.test(resolved.memoryMax)) {
    throw invalid('--memory takes a size such as 4G');
  }

  if (!/^\d+%$/.test(resolved.cpuQuota)) {
    throw invalid('--cpu takes a percentage such as 200%');
  }
};

/**
 * The manifest an install writes: what the daemon may drive on this node.
 *
 * @param {InstallOptions} options - The install
 * @returns {RunnerManifest} The manifest
 */
export const installManifest = options => ({
  version: 1,
  root: options.root,
  vespiaryHome: options.vespiaryHome,
  kinds: options.kinds,
  daemonPort: options.daemonPort,
  orchestrator: {
    user: ORCHESTRATOR_USER,
    uid: options.firstUid - 1,
    healthPort: options.healthPort,
  },
  slots: Array.from({ length: options.instances }, (_, index) => ({
    n: index + 1,
    user: `${SLOT_USER_PREFIX}${index + 1}`,
    uid: options.firstUid + index,
    healthPort: options.healthPort + index + 1,
  })),
});

/**
 * A step that runs a command unless a check command succeeds first.
 *
 * @param {string} why - What it is for
 * @param {string[]} argv - The command
 * @returns {InstallStep} The step
 */
const run = (why, argv) => ({ kind: 'run', argv, why });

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
const userSteps = manifest => {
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
const dirSteps = (manifest, options) => {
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
const fileSteps = (manifest, options) => {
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

/**
 * Every step of `vespiary install runners`, in order. Re-running it is safe:
 * existing users and groups make their step fail, which the runner ignores
 * for `useradd`, `groupadd` and `usermod`.
 *
 * @param {Partial<InstallOptions>} given - What the admin gave
 * @param {RunnerManifest | null} [existing] - The install so far, whose
 * GitHub Actions slots stay
 * @returns {{ manifest: RunnerManifest, steps: InstallStep[] }} The plan
 */
export const planRunnerInstall = (given, existing = null) => {
  const options = installOptions(given);
  const fresh = installManifest(options);
  const manifest = existing?.github
    ? {
        ...fresh,
        kinds: [...new Set([...fresh.kinds, ...existing.kinds])],
        github: existing.github,
      }
    : fresh;
  const layout = runnerLayout(manifest);

  return {
    manifest,
    steps: [
      ...userSteps(manifest),
      ...dirSteps(manifest, options),
      run('the skeleton every slot home is reset from', [
        'cp',
        '-rT',
        '/etc/skel',
        layout.skeleton,
      ]),
      run('the vendor binary the units run', [
        'ln',
        '-sfn',
        options.binary,
        layout.binary,
      ]),
      ...fileSteps(manifest, options),
      ...['/etc/cron.deny', '/etc/at.deny'].flatMap(path =>
        manifest.slots.map(slot => ({
          kind: /** @type {const} */ ('line'),
          path,
          line: slot.user,
        }))
      ),
      run('systemd reads the new units', ['systemctl', 'daemon-reload']),
      run('rootless Docker for every slot user', [
        'systemctl',
        '--global',
        'enable',
        DOCKERD_USER_UNIT,
      ]),
    ],
  };
};

/**
 * Adds a line to a list, once.
 *
 * @param {string} path - The list, such as `/etc/cron.deny`
 * @param {string} line - The line
 * @returns {Promise<void>}
 */
const addLine = async (path, line) => {
  const current = await readTextFile(path);
  const text = current ?? '';

  if (text.split('\n').includes(line)) {
    return;
  }

  // An admin's list may end without a newline: two names would join.
  const start = text === '' || text.endsWith('\n') ? '' : '\n';

  await appendFile(path, `${start}${line}\n`, { mode: 0o644 });
};

/** Commands whose failure means the thing already exists. */
const IDEMPOTENT = new Set(['useradd', 'groupadd', 'usermod']);

/**
 * Runs an install plan as root, in directories that only root can change.
 *
 * @param {InstallStep[]} steps - The plan
 * @param {{ env: NodeJS.ProcessEnv, onStep?: (step: InstallStep) => void }}
 * options - The environment and a progress callback
 * @returns {Promise<void>}
 */
export const runRunnerInstall = async (steps, options) => {
  const env = minimalEnv(options.env);

  for (const step of steps) {
    options.onStep?.(step);

    if (step.kind === 'line') {
      await addLine(step.path, step.line);
      continue;
    }

    if (step.kind !== 'run') {
      // Also one of root's that is there already is checked.
      await requireOwnDir(
        step.kind === 'dir' && step.owner === 'root'
          ? step.path
          : dirname(step.path)
      );
    }

    if (step.kind === 'write') {
      await mkdir(dirname(step.path), { recursive: true, mode: 0o755 });
      // By a rename: a reset that runs now goes on reading the old script.
      await writeFileAtomic(step.path, step.content, { mode: step.mode });
      await chmod(step.path, step.mode);
      continue;
    }

    const argv =
      step.kind === 'dir'
        ? [
            'install',
            '-d',
            '-o',
            step.owner,
            '-g',
            step.group,
            '-m',
            step.mode.toString(8),
            step.path,
          ]
        : step.argv;
    const [command = '', ...args] = argv;
    const result = await runCommand(command, args, {
      env,
      timeoutMs: STEP_TIMEOUT_MS,
    });

    if (result.code !== 0 && !IDEMPOTENT.has(command)) {
      throw unavailable(`${argv.join(' ')}: ${commandFailure(result)}`);
    }
  }
};
