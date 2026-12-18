import { join } from 'node:path';

import { z } from 'zod';

import { invalid } from '#core/errors.mjs';

import {
  DEFAULT_DAEMON_PORT,
  DEFAULT_RUNNERS_ROOT,
  MAX_SLOTS,
  RUNNERS_SLICE,
  SUBID_COUNT,
} from '../constants.mjs';
import { runnerLayout } from '../manifest.mjs';
import { renderDockerdUserUnit, renderSlice } from '../units.mjs';
import {
  CI_DOCKER_GROUP,
  CI_DOCKERD_USER_UNIT,
  CI_FIRST_UID,
  CI_GROUP,
  CI_SUBID_START,
  CI_UNIT,
  CI_USER_PREFIX,
} from './constants.mjs';
import {
  renderCiPolkitRule,
  renderCiSlotDropIn,
  renderCiUnit,
  renderCiUserSliceDropIn,
  renderJobHook,
  renderSlotCleanup,
  renderSlotCredential,
  renderSlotPrepare,
  renderSlotRun,
} from './units.mjs';

/** @import { InstallStep, RunnerManifest } from '../types.d.ts' */

const SYSTEMD_DIR = '/etc/systemd/system';
const MANIFEST = '/etc/vespiary/runners.json';

/**
 * @typedef {object} GithubInstallOptions
 * @property {number} maxSlots - Slots: one user and unit each
 * @property {string} root - Where runner files live
 * @property {string} vespiaryHome - The daemon's data directory
 * @property {string} vespiaryUser - The daemon's user
 * @property {number} daemonPort - The daemon's port, which no job may bind
 * @property {'none' | 'rootless'} docker - Rootless Docker per slot, or none
 * @property {'x64' | 'arm64'} arch - The runner's architecture
 * @property {string} memoryMax - Memory per slot
 * @property {string} cpuQuota - CPU per slot
 */

/**
 * The runner architecture of this machine.
 *
 * @param {string} [arch] - `process.arch`
 * @returns {'x64' | 'arm64'} The architecture
 */
export const runnerArch = (arch = process.arch) => {
  if (arch === 'x64' || arch === 'arm64') {
    return arch;
  }

  throw invalid(`GitHub publishes no Linux runner for ${arch}`);
};

const absolute = z.string().regex(/^\/[\w./-]+$/, 'a plain absolute path');

const installSchema = z.object({
  maxSlots: z.number().int().min(1).max(MAX_SLOTS).default(1),
  root: absolute.default(DEFAULT_RUNNERS_ROOT),
  vespiaryHome: absolute.default('/var/lib/vespiary'),
  vespiaryUser: z
    .string()
    .regex(/^[a-z_][\w-]{0,31}$/)
    .default('vespiary'),
  daemonPort: z
    .number()
    .int()
    .min(1024)
    .max(65_535)
    .default(DEFAULT_DAEMON_PORT),
  docker: z.enum(['none', 'rootless']).default('none'),
  arch: z.enum(['x64', 'arm64']),
  memoryMax: z
    .string()
    .regex(/^\d+[KMGT]?$/, 'a size such as 4G')
    .default('4G'),
  cpuQuota: z
    .string()
    .regex(/^\d+%$/, 'a percentage such as 200%')
    .default('200%'),
});

/**
 * Fills in and checks the GitHub install's options. An existing install
 * fixes the root and the daemon's home.
 *
 * @param {Partial<GithubInstallOptions>} given - What the admin gave
 * @param {RunnerManifest | null} existing - The install so far
 * @returns {GithubInstallOptions} The options
 */
export const githubInstallOptions = (given, existing) => {
  const parsed = installSchema.safeParse({
    ...given,
    root: given.root ?? existing?.root,
    vespiaryHome: given.vespiaryHome ?? existing?.vespiaryHome,
    daemonPort: given.daemonPort ?? existing?.daemonPort,
    arch: given.arch ?? runnerArch(),
  });

  if (!parsed.success) {
    throw invalid(
      `invalid GitHub runner install: ${parsed.error.issues.map(issue => `${issue.path.join('.')} ${issue.message}`).join('; ')}`
    );
  }

  if (existing && existing.root !== parsed.data.root) {
    throw invalid(
      `runners are installed under ${existing.root}: install GitHub slots there too`
    );
  }

  return parsed.data;
};

/**
 * The manifest with GitHub slots added to whatever was installed before.
 *
 * @param {GithubInstallOptions} options - The GitHub install
 * @param {RunnerManifest | null} existing - The install so far
 * @returns {RunnerManifest} The manifest
 */
export const githubManifest = (options, existing) => ({
  version: 1,
  root: options.root,
  vespiaryHome: options.vespiaryHome,
  daemonPort: options.daemonPort,
  slots: [],
  ...existing,
  kinds: [...new Set([...(existing?.kinds ?? []), 'github'])],
  github: {
    slots: Array.from({ length: options.maxSlots }, (_, index) => ({
      n: index + 1,
      user: `${CI_USER_PREFIX}${index + 1}`,
      uid: CI_FIRST_UID + index,
    })),
    docker: options.docker,
    arch: options.arch,
    memoryMax: options.memoryMax,
    cpuQuota: options.cpuQuota,
  },
});

/**
 * A command step.
 *
 * @param {string} why - What it is for
 * @param {string[]} argv - The command
 * @returns {InstallStep} The step
 */
const run = (why, argv) => ({ kind: 'run', argv, why });

/**
 * A directory step.
 *
 * @param {string} path - The directory
 * @param {[string, string, number]} access - Owner, group and mode
 * @returns {InstallStep} The step
 */
const dir = (path, [owner, group, mode]) => ({
  kind: 'dir',
  path,
  owner,
  group,
  mode,
});

/**
 * A root-owned file step.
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
 * The slot users: one per slot, in no group of the daemon's, of the job
 * agents', of Docker's or of the Claude slots', each with its own
 * subordinate ids.
 *
 * @param {RunnerManifest} manifest - The install
 * @param {GithubInstallOptions} options - The options
 * @returns {InstallStep[]} The steps
 */
const userSteps = (manifest, options) => {
  const layout = runnerLayout(manifest);
  const rootless = options.docker === 'rootless';
  /** @type {InstallStep[]} */
  const steps = [
    run('the group of GitHub slot users, to read the runner cache', [
      'groupadd',
      '--force',
      '--system',
      CI_GROUP,
    ]),
  ];

  if (rootless) {
    steps.push(
      run("the group the CI slots' rootless Docker user unit starts for", [
        'groupadd',
        '--force',
        '--system',
        CI_DOCKER_GROUP,
      ])
    );
  }

  for (const slot of manifest.github?.slots ?? []) {
    const first = CI_SUBID_START + (slot.n - 1) * SUBID_COUNT;
    const range = `${first}-${first + SUBID_COUNT - 1}`;
    const groups = rootless ? `${CI_GROUP},${CI_DOCKER_GROUP}` : CI_GROUP;

    steps.push(
      run(`GitHub slot ${slot.n}'s user`, [
        'useradd',
        '--system',
        '--uid',
        String(slot.uid),
        '--user-group',
        '--groups',
        groups,
        '--home-dir',
        layout.ciHome(slot.n),
        '--no-create-home',
        '--shell',
        '/bin/bash',
        slot.user,
      ]),
      run(
        `GitHub slot ${slot.n}'s subordinate ids, apart from every other user`,
        ['usermod', '--add-subuids', range, '--add-subgids', range, slot.user]
      )
    );

    if (rootless) {
      steps.push(
        run(`GitHub slot ${slot.n}'s user manager, for its rootless Docker`, [
          'loginctl',
          'enable-linger',
          slot.user,
        ])
      );
    }
  }

  return steps;
};

/**
 * The directories: the cache the daemon owns and slots read, each slot's
 * own files, the state root writes and the hook drop boxes the daemon reads.
 *
 * @param {RunnerManifest} manifest - The install
 * @param {GithubInstallOptions} options - The options
 * @returns {InstallStep[]} The steps
 */
const dirSteps = (manifest, options) => {
  const layout = runnerLayout(manifest);
  const daemon = options.vespiaryUser;

  return [
    dir(layout.root, ['root', 'root', 0o755]),
    dir(layout.ciDir, ['root', 'root', 0o755]),
    dir(layout.ciBin, ['root', 'root', 0o755]),
    dir(layout.ciSkeleton, ['root', 'root', 0o755]),
    // setgid: what the daemon extracts takes the slots' group.
    dir(join(layout.ciDir, 'cache'), [daemon, CI_GROUP, 0o2750]),
    dir(join(layout.ciDir, 'slots'), ['root', 'root', 0o755]),
    dir(join(layout.ciDir, 'home'), ['root', 'root', 0o755]),
    dir(join(layout.ciDir, 'state'), ['root', daemon, 0o750]),
    // Where root holds a start file it took from the daemon.
    dir(join(layout.ciDir, 'spool'), ['root', 'root', 0o700]),
    dir(join(layout.ciDir, 'events'), ['root', 'root', 0o755]),
    dir(layout.logsDir, ['root', daemon, 0o750]),
    dir(layout.secretsDir, [daemon, daemon, 0o700]),
    dir(join(layout.secretsDir, 'github'), [daemon, daemon, 0o700]),
    ...(manifest.github?.slots ?? []).flatMap(slot => [
      dir(layout.ciSlot(slot.n), [slot.user, slot.user, 0o700]),
      dir(layout.ciHome(slot.n), [slot.user, slot.user, 0o700]),
      // The hooks write as the slot user; the daemon reads and deletes.
      dir(join(layout.ciDir, 'events', String(slot.n)), [
        slot.user,
        daemon,
        0o2770,
      ]),
    ]),
  ];
};

/**
 * The unit, drop-ins, polkit rule, scripts and manifest.
 *
 * @param {RunnerManifest} manifest - The install
 * @param {GithubInstallOptions} options - The options
 * @returns {InstallStep[]} The steps
 */
const fileSteps = (manifest, options) => {
  const layout = runnerLayout(manifest);

  return [
    file(join(SYSTEMD_DIR, `${CI_UNIT}@.service`), renderCiUnit(manifest)),
    file(join(SYSTEMD_DIR, RUNNERS_SLICE), renderSlice()),
    ...(manifest.github?.slots ?? []).flatMap(slot => [
      file(
        join(SYSTEMD_DIR, `${CI_UNIT}@${slot.n}.service.d`, 'slot.conf'),
        renderCiSlotDropIn(manifest, slot)
      ),
      file(
        join(SYSTEMD_DIR, `user-${slot.uid}.slice.d`, 'vespiary-ci.conf'),
        renderCiUserSliceDropIn(manifest)
      ),
    ]),
    ...(options.docker === 'rootless'
      ? [
          file(
            join('/etc/systemd/user', CI_DOCKERD_USER_UNIT),
            renderDockerdUserUnit(CI_DOCKER_GROUP)
          ),
        ]
      : []),
    file(
      '/etc/polkit-1/rules.d/51-vespiary-ci.rules',
      renderCiPolkitRule(manifest, options.vespiaryUser)
    ),
    file(
      join(layout.ciBin, 'slot-credential'),
      renderSlotCredential(manifest, options.vespiaryUser),
      0o755
    ),
    file(
      join(layout.ciBin, 'slot-prepare'),
      renderSlotPrepare(manifest),
      0o755
    ),
    file(join(layout.ciBin, 'slot-run'), renderSlotRun(manifest), 0o755),
    file(
      join(layout.ciBin, 'slot-cleanup'),
      renderSlotCleanup(manifest),
      0o755
    ),
    file(
      join(layout.ciBin, 'job-started'),
      renderJobHook(manifest, 'started'),
      0o755
    ),
    file(
      join(layout.ciBin, 'job-completed'),
      renderJobHook(manifest, 'completed'),
      0o755
    ),
    file(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`),
  ];
};

/**
 * Every step of `vespiary install runners --kind github`, in order. It adds
 * to an existing install of Claude slots, or stands alone on a node that
 * only runs CI. Re-running it is safe.
 *
 * @param {Partial<GithubInstallOptions>} given - What the admin gave
 * @param {RunnerManifest | null} existing - The install so far
 * @returns {{ manifest: RunnerManifest, steps: InstallStep[] }} The plan
 */
export const planGithubInstall = (given, existing) => {
  const options = githubInstallOptions(given, existing);
  const manifest = githubManifest(options, existing);
  const layout = runnerLayout(manifest);
  const slots = manifest.github?.slots ?? [];

  return {
    manifest,
    steps: [
      ...userSteps(manifest, options),
      ...dirSteps(manifest, options),
      run('the skeleton every GitHub slot home is reset from', [
        'cp',
        '-rT',
        '/etc/skel',
        layout.ciSkeleton,
      ]),
      ...fileSteps(manifest, options),
      ...['/etc/cron.deny', '/etc/at.deny'].flatMap(path =>
        slots.map(slot => ({
          kind: /** @type {const} */ ('line'),
          path,
          line: slot.user,
        }))
      ),
      run('systemd reads the new units', ['systemctl', 'daemon-reload']),
      ...(options.docker === 'rootless'
        ? [
            run('rootless Docker for every slot user', [
              'systemctl',
              '--global',
              'enable',
              CI_DOCKERD_USER_UNIT,
            ]),
          ]
        : []),
    ],
  };
};
