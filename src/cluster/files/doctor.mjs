import { mkdtempDisposable, opendir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** @import { FilesConfig } from './types.d.ts' */

/**
 * Check the configured folder using the calling process’s privacy grants.
 * @param {FilesConfig['roots'][number]} root - Configured share
 * @param {NodeJS.Platform} platform - Host OS
 * @param {boolean} [daemon] - Run under the login service
 * @returns {Promise<{id:string,label:string,status:'ok'|'fail',detail:string}>} Folder result
 */
export const folderCheck = async (root, platform, daemon = false) => {
  const path = resolve(root.path.replace(/^~(?=[/\\]|$)/, () => homedir()));
  const base = {
    id: `folder-${root.name}`,
    label: `${root.name} (${root.mode}) ${path}`,
  };
  const mac = platform === 'darwin';
  const hint = mac
    ? `System Settings → Privacy & Security → Files and Folders: allow Node for this folder or volume. If unavailable, add ${
        process.execPath
      } under Full Disk Access and restart the LaunchAgent.`
    : 'Grant your account folder access in Properties → Security. No Defender exclusions needed.';
  try {
    if (
      platform === 'win32' &&
      process.platform === 'win32' &&
      !/^[a-z]:[\\/]/i.test(path)
    ) {
      return { ...base, status: 'fail', detail: 'Use a local drive path' };
    }
    await using dir = await opendir(path);
    await dir.read();
    if (root.mode === 'inbox') {
      await using probe = await mkdtempDisposable(
        join(path, '.vespiary-check-')
      );
    }
    return {
      ...base,
      status: 'ok',
      detail: daemon
        ? 'Accessible to the daemon'
        : shellDetail(path, mac, hint),
    };
  } catch (error) {
    return {
      ...base,
      status: 'fail',
      detail: `${/** @type {NodeJS.ErrnoException} */ (error).code}: ${hint}`,
    };
  }
};

/**
 * @param {string} path - Folder tested by the CLI
 * @param {boolean} mac - macOS privacy rules apply
 * @param {string} hint - Permission guidance
 * @returns {string}
 * A shell-specific hint for paths subject to macOS privacy controls.
 */
const shellDetail = (path, mac, hint) =>
  mac && /\/(Desktop|Documents|Downloads|Volumes)(\/|$)/i.test(path)
    ? `Accessible here. If launchd is denied, ${hint}`
    : 'Accessible from this shell';
