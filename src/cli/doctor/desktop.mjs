import { folderCheck } from '#cluster/files/doctor.mjs';
import { runCommand } from '#core/process.mjs';

import { LABEL, launchctl, taskName } from '../desktop.mjs';

/** @import { Check } from '../types.d.ts' */
/** @import { FilesConfig } from '#cluster/files/types.d.ts' */

/**
 * @param {FilesConfig} files - Local shares
 * @param {Check[] | undefined} results - Service checks, if available
 * @returns {Promise<Check[]>} Login service and folder checks
 */
export const desktopChecks = async (files, results) => {
  const windows = process.platform === 'win32';
  let result;
  if (windows) {
    result = await runCommand('schtasks.exe', ['/Query', '/TN', taskName()], {
      env: process.env,
      timeoutMs: 10000,
    });
  } else {
    result = await launchctl(['print', `gui/${process.getuid?.()}/${LABEL}`]);
  }
  let folders = results;
  if (!folders) {
    folders = await Promise.all(
      files.roots.map(root => folderCheck(root, process.platform))
    );
  }
  return [serviceCheck(windows, result.code === 0), ...folders];
};

/**
 * @param {boolean} windows - Task Scheduler or launchd
 * @param {boolean} found - Service query succeeded
 * @returns {Check} Service status and recovery command
 */
export const serviceCheck = (windows, found) => {
  const loaded = windows ? 'Registered' : 'Loaded';
  const flag = windows ? '--windows' : '--launchd';
  return {
    id: 'login-service',
    label: windows
      ? 'Logon task (no Defender exclusions needed)'
      : 'LaunchAgent',
    status: found ? 'ok' : 'warn',
    detail: found ? loaded : `Run vespiary install service ${flag}`,
  };
};
