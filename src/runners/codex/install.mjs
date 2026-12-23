import { join } from 'node:path';

import { invalid } from '#core/errors.mjs';

import { DEFAULT_DAEMON_PORT, MAX_SLOTS } from '../constants.mjs';
import {
  CODEX_LOGIN_UNIT,
  CODEX_PAIR_UNIT,
  CODEX_RESET_UNIT,
  CODEX_UNIT,
  CODEX_USER_PREFIX,
  DEFAULT_CODEX_FIRST_UID,
  DEFAULT_CODEX_MANIFEST,
  DEFAULT_CODEX_ROOT,
} from './constants.mjs';
import { codexLayout } from './manifest.mjs';
import { renderCodexCredential, renderCodexRun } from './scripts.mjs';
import {
  renderCodexLoginUnit,
  renderCodexPairUnit,
  renderCodexPolkitRule,
  renderCodexResetUnit,
  renderCodexUnit,
  renderCodexUserSliceDropIn,
} from './units.mjs';

/**
 * @import {
 *   CodexManifest,
 *   InstallOptions,
 *   InstallStep,
 * } from '../types.d.ts'
 */

const SYSTEMD_DIR = '/etc/systemd/system';
const NOLOGIN = '/usr/sbin/nologin';

/** Where the polkit rule of the Codex units goes. */
export const CODEX_POLKIT_RULE =
  '/etc/polkit-1/rules.d/50-vespiary-codex.rules';

/**
 * Refuses options that would render a broken or unsafe unit.
 *
 * @param {InstallOptions} resolved - The options
 * @returns {void}
 */
const checkCodexOptions = resolved => {
  if (resolved.instances < 1 || resolved.instances > MAX_SLOTS) {
    throw invalid(`--instances must be 1 to ${MAX_SLOTS}`);
  }

  for (const path of [resolved.root, resolved.vespiaryHome, resolved.binary]) {
    if (!/^\/[\w./-]+$/.test(path)) {
      throw invalid(`${path} is not a plain absolute path`);
    }
  }

  // It is written into root's script and the polkit rule.
  if (!/^[a-z_][\w-]{0,31}$/.test(resolved.vespiaryUser)) {
    throw invalid(`${resolved.vespiaryUser} is not a user name`);
  }

  // CODEX_HOME under the temporary directory makes Codex refuse its helper
  // binaries, and /tmp is per unit here anyway.
  if (/^\/(?:tmp|var\/tmp)(?:\/|$)/.test(resolved.root)) {
    throw invalid('--root must not be under /tmp or /var/tmp');
  }

  if (!/^\d+[KMGT]?$/.test(resolved.memoryMax)) {
    throw invalid('--memory takes a size such as 4G');
  }

  if (!/^\d+%$/.test(resolved.cpuQuota)) {
    throw invalid('--cpu takes a percentage such as 200%');
  }
};

/**
 * Fills in the Codex install's defaults and checks them.
 *
 * @param {Partial<InstallOptions>} options - What the admin gave
 * @returns {InstallOptions} The options
 */
export const codexInstallOptions = options => {
  const resolved = {
    instances: options.instances ?? 1,
    root: options.root ?? DEFAULT_CODEX_ROOT,
    vespiaryHome: options.vespiaryHome ?? '/var/lib/vespiary',
    vespiaryUser: options.vespiaryUser ?? 'vespiary',
    healthPort: 0,
    daemonPort: options.daemonPort ?? DEFAULT_DAEMON_PORT,
    firstUid: options.firstUid ?? DEFAULT_CODEX_FIRST_UID,
    memoryMax: options.memoryMax ?? '4G',
    cpuQuota: options.cpuQuota ?? '200%',
    binary: options.binary ?? '/usr/local/bin/codex',
    kinds: ['codex'],
  };

  checkCodexOptions(resolved);

  return resolved;
};

/**
 * The manifest a Codex install writes.
 *
 * @param {InstallOptions} options - The install
 * @returns {CodexManifest} The manifest
 */
export const codexInstallManifest = options => ({
  version: 1,
  kind: 'codex',
  root: options.root,
  vespiaryHome: options.vespiaryHome,
  daemonPort: options.daemonPort,
  instances: Array.from({ length: options.instances }, (_, index) => ({
    n: index + 1,
    user: `${CODEX_USER_PREFIX}${index + 1}`,
    uid: options.firstUid + index,
  })),
});

/**
 * A step that runs a command.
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
 * One user per instance, without a login shell, cron or at.
 *
 * @param {CodexManifest} manifest - The install
 * @returns {InstallStep[]} The steps
 */
const userSteps = manifest => {
  const layout = codexLayout(manifest);

  return manifest.instances.flatMap(instance => [
    run(`instance ${instance.n}'s user, owner of its CODEX_HOME`, [
      'useradd',
      '--system',
      '--uid',
      String(instance.uid),
      '--user-group',
      '--home-dir',
      layout.home(instance.n),
      '--no-create-home',
      '--shell',
      NOLOGIN,
      instance.user,
    ]),
  ]);
};

/**
 * The directories: each home readable by its user only, each config
 * directory written by the daemon and read by its instance, and the pairing
 * and sign-in output for the daemon alone. Each is made in a directory of
 * root's; an instance's units make the CODEX_HOME in its home as its user.
 *
 * The output directory is root's and made anew. The files in it are the
 * daemon's, which reads and empties them.
 *
 * @param {CodexManifest} manifest - The install
 * @param {InstallOptions} options - The install
 * @returns {InstallStep[]} The steps
 */
const dirSteps = (manifest, options) => {
  const layout = codexLayout(manifest);
  const daemon = options.vespiaryUser;

  return [
    dir(layout.root, 'root', 'root', 0o755),
    dir(layout.binDir, 'root', 'root', 0o755),
    dir(join(layout.root, 'home'), 'root', 'root', 0o755),
    dir(join(layout.root, 'work'), 'root', 'root', 0o755),
    dir(join(layout.root, 'config'), 'root', 'root', 0o755),
    dir(layout.logsDir, 'root', daemon, 0o750),
    run('the output of an install from before goes', [
      'rm',
      '-rf',
      '--',
      layout.outDir,
    ]),
    dir(layout.outDir, 'root', daemon, 0o750),
    ...manifest.instances
      .flatMap(({ n }) => [layout.pairOut(n), layout.loginOut(n)])
      .map(path =>
        run('systemd writes it, the daemon reads and empties it', [
          'install',
          '-T',
          '-o',
          daemon,
          '-g',
          daemon,
          '-m',
          '600',
          '/dev/null',
          path,
        ])
      ),
    ...manifest.instances.flatMap(instance => [
      dir(layout.home(instance.n), instance.user, instance.user, 0o700),
      dir(layout.work(instance.n), instance.user, instance.user, 0o700),
      // setgid: files the daemon writes take the instance's group.
      dir(layout.config(instance.n), daemon, instance.user, 0o2750),
    ]),
  ];
};

/**
 * A drop-in on each instance user's slice.
 *
 * @param {CodexManifest} manifest - The install
 * @returns {InstallStep[]} The steps
 */
const sliceSteps = manifest =>
  manifest.instances.map(({ uid }) =>
    file(
      join(SYSTEMD_DIR, `user-${uid}.slice.d`, 'vespiary-codex.conf'),
      renderCodexUserSliceDropIn()
    )
  );

/**
 * Every step of `vespiary install runners --kind codex`, in order. Running
 * it again adds instances; existing users make `useradd` fail, which the
 * runner ignores.
 *
 * @param {Partial<InstallOptions> & { manifestPath?: string }} given - What
 * the admin gave
 * @returns {{ manifest: CodexManifest, steps: InstallStep[] }} The plan
 */
export const planCodexInstall = given => {
  const options = codexInstallOptions(given);
  const manifest = codexInstallManifest(options);
  const layout = codexLayout(manifest);

  return {
    manifest,
    steps: [
      ...userSteps(manifest),
      ...dirSteps(manifest, options),
      run('the Codex binary the units run, pinned to this path', [
        'ln',
        '-sfn',
        options.binary,
        layout.binary,
      ]),
      file(
        join(layout.binDir, 'codex-credential'),
        renderCodexCredential(manifest, options.vespiaryUser),
        0o755
      ),
      file(join(layout.binDir, 'codex-run'), renderCodexRun(manifest), 0o755),
      file(
        join(SYSTEMD_DIR, `${CODEX_UNIT}@.service`),
        renderCodexUnit(manifest, options)
      ),
      file(
        join(SYSTEMD_DIR, `${CODEX_PAIR_UNIT}@.service`),
        renderCodexPairUnit(manifest)
      ),
      file(
        join(SYSTEMD_DIR, `${CODEX_LOGIN_UNIT}@.service`),
        renderCodexLoginUnit(manifest)
      ),
      file(
        join(SYSTEMD_DIR, `${CODEX_RESET_UNIT}@.service`),
        renderCodexResetUnit(manifest)
      ),
      ...sliceSteps(manifest),
      file(
        CODEX_POLKIT_RULE,
        renderCodexPolkitRule(manifest, options.vespiaryUser)
      ),
      file(
        given.manifestPath ?? DEFAULT_CODEX_MANIFEST,
        `${JSON.stringify(manifest, null, 2)}\n`
      ),
      ...['/etc/cron.deny', '/etc/at.deny'].flatMap(path =>
        manifest.instances.map(instance => ({
          kind: /** @type {const} */ ('line'),
          path,
          line: instance.user,
        }))
      ),
      run('systemd reads the new units', ['systemctl', 'daemon-reload']),
    ],
  };
};
