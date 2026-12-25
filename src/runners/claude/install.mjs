import { DOCKERD_USER_UNIT } from '#runners/claude/units.mjs';
import { installOptions, installManifest } from '#runners/install-options.mjs';
import {
  run,
  userSteps,
  dirSteps,
  fileSteps,
} from '#runners/install-steps.mjs';
import { runnerLayout } from '#runners/manifest.mjs';

export { installOptions, installManifest } from '#runners/install-options.mjs';
export { runRunnerInstall } from '#runners/run-install.mjs';

/** @import { InstallOptions, InstallStep, RunnerManifest } from '#runners/types.d.ts' */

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
