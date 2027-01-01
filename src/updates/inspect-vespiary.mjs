import { join } from 'node:path';

import { z } from 'zod';

import { shellJoin } from '#core/shell.mjs';
import {
  ROOT_RUNS,
  VESPIARY_PACKAGE,
  VESPIARY_RELEASES,
  VESPIARY_REPO,
} from '#updates/constants.mjs';
import {
  cachedLatest,
  vespiaryLatest,
  vespiaryLineLatest,
} from '#updates/latest.mjs';
import { allWritable, npmPrefixOf } from '#updates/npm-install.mjs';
import { packageOwner, packageUpdate } from '#updates/ownership.mjs';
import {
  imageCommand,
  imagePrerequisites,
  tarballDownloadSteps,
  withServiceRefresh,
} from '#updates/system.mjs';
import { isPrerelease, lineOf, stateOf } from '#updates/versions.mjs';

/**
 * @import {
 *   InstallKind,
 *   LatestVersion,
 *   PackageManager,
 *   ScanContext,
 *   UpdateItem,
 *   UpdateState,
 * } from './types.d.ts'
 */

export const packageJson = z.object({ version: z.string().min(1).max(64) });

/**
 * The commands that install a release's tarball into an npm prefix, the way
 * the README does by hand: download the tarball and the release's
 * `SHA256SUMS`, check one against the other and install the checked file.
 * Vespiary is only published there.
 *
 * @param {ScanContext} scan - The scan
 * @param {{ prefix: string, version: string | null }} target - The prefix
 * Vespiary is in and the release to install, null when none is known
 * @returns {Promise<string | null>} The command, or null without a release
 */
export const releaseCommand = async (scan, { prefix, version }) => {
  if (!version) {
    return null;
  }

  const modules = join(prefix, 'lib', 'node_modules');
  const owned = await allWritable(scan.deps, [
    join(modules, VESPIARY_PACKAGE),
    modules,
    join(prefix, 'bin'),
  ]);
  const tarball = `vespiary-${version}.tgz`;
  const base = `${VESPIARY_RELEASES}/download/v${version}`;
  const install = shellJoin([
    ...(owned ? [] : ROOT_RUNS),
    'npm',
    'install',
    '--global',
    '--engine-strict',
    '--prefix',
    prefix,
    `./${tarball}`,
  ]);

  return [
    ...tarballDownloadSteps(base, tarball, 'SHA256SUMS'),
    owned ? `(umask go-w && ${install})` : install,
  ].join(' && ');
};

/**
 * How Vespiary itself was installed and the commands that update it. The
 * daemon never updates itself: the new version needs a restart, and on a
 * system service the package belongs to root.
 *
 * @param {ScanContext} scan - The scan
 * @param {{ container: boolean, version: string | null, state: UpdateState }}
 * target - Deployment type, release found by the scan and installation state
 * @returns {Promise<{ install: InstallKind, command: string | null }>} How
 */
export const vespiaryInstall = async (scan, { container, version, state }) => {
  if (['win32', 'darwin'].includes(process.platform)) {
    return { install: 'other', command: null };
  }
  const { deps } = scan;
  const root = deps.packageRoot;

  if (container) {
    return {
      install: 'image',
      command: imageCommand(deps, version, state),
    };
  }

  const checkout = await deps.exists(join(root, '.git'));

  if (checkout) {
    return {
      install: 'checkout',
      command: `${shellJoin(['git', '-C', root, 'pull', '--ff-only'])} && ${shellJoin(['npm', '--prefix', root, 'ci', '--omit=dev'])}`,
    };
  }

  const prefix = npmPrefixOf(root, VESPIARY_PACKAGE);

  if (prefix) {
    const command = await releaseCommand(scan, { prefix, version });

    return { install: 'npm', command };
  }

  return { install: 'other', command: null };
};

/**
 * The version Vespiary can move to. A release follows the latest release; a
 * prerelease also follows the newer prereleases of its own line, so
 * `0.3.0-rc.1` is offered `0.3.0-rc.2` before `0.3.0` is out.
 *
 * @param {ScanContext} scan - The scan
 * @param {string} installed - The version on disk
 * @returns {Promise<LatestVersion>} The target, and for a prerelease the
 * latest release beside it
 */
export const vespiaryLatestFor = (scan, installed) => {
  const { deps, now, force } = scan;

  if (!isPrerelease(installed)) {
    return cachedLatest(scan.latest, { key: 'vespiary', now, force }, () =>
      vespiaryLatest(deps, now)
    );
  }

  const line = lineOf(installed);

  return cachedLatest(
    scan.latest,
    { key: `vespiary:${line}`, now, force },
    () => vespiaryLineLatest(deps, now, line)
  );
};

/**
 * Why a release lookup has no fresh version.
 *
 * @param {LatestVersion} latest - The lookup
 * @returns {string | null} The issue, if any
 */
export const releaseIssue = latest => {
  if (latest.error) {
    return `latest unknown: ${latest.error}`;
  }
  return latest.version ? null : 'no release published yet';
};

/**
 * What a prerelease newer than every release is next to the releases.
 *
 * @param {string | null | undefined} stable - The latest release
 * @returns {string} The note
 */
export const prereleaseNote = stable =>
  stable
    ? `newer than the latest release ${stable}`
    : 'no release is out yet, only pre-releases';

/**
 * Vespiary itself: the running version, the one on disk (a restart pending
 * when they differ) and the latest release.
 *
 * @param {ScanContext} scan - The scan
 * @param {{container:boolean, manager: PackageManager | null}} host - System details
 * @returns {Promise<UpdateItem>} The item
 */
export const vespiaryItem = async (scan, host) => {
  const { deps } = scan;
  const { container } = host;
  const manifest = join(deps.packageRoot, 'package.json');
  const text = await deps.readText(manifest);
  const onDisk = packageJson.parse(JSON.parse(text)).version;
  const running = deps.runningVersion;
  const restartPending = onDisk !== running;
  const latest = await vespiaryLatestFor(scan, onDisk);
  const owner = await packageOwner(deps, host, manifest, manifest);
  const desktop = ['win32', 'darwin'].includes(process.platform);
  const base = {
    id: 'vespiary',
    kind: /** @type {const} */ ('vespiary'),
    label: 'Vespiary',
    path: deps.packageRoot,
    restartPending,
  };
  if (owner) {
    const details = packageUpdate(owner, onDisk, latest.version);
    if (restartPending) {
      details.note = `${onDisk} is installed.`;
    }
    const options = { container, onlyRefresh: restartPending };
    return { ...base, ...details, ...withServiceRefresh(details, options) };
  }
  const state = stateOf(onDisk, latest.version);
  const how = await vespiaryInstall(scan, {
    container,
    version: latest.version,
    state,
  });
  const notes = [
    container && how.command ? imagePrerequisites(deps) : null,
    desktop
      ? 'Update manually using the per-user installer and restart the login service'
      : null,
    restartPending ? `${onDisk} is installed.` : null,
    releaseIssue(latest),
    state === 'current' && !restartPending && isPrerelease(onDisk)
      ? prereleaseNote(latest.stable)
      : null,
  ].filter(Boolean);

  const instructions = withServiceRefresh(
    { command: how.command, note: notes.length ? notes.join('; ') : null },
    { container, onlyRefresh: restartPending && state !== 'outdated' }
  );

  return {
    ...base,
    installed: running,
    latest: latest.version,
    source: `GitHub releases ${VESPIARY_REPO}`,
    state,
    applicable: false,
    install: how.install,
    ...instructions,
  };
};
