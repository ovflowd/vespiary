import { lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { sep } from 'node:path';
import { mock } from 'node:test';

import { CLI_ENTRY } from '#core/shell.mjs';
import { hookFiles } from '#security/hook-entry.mjs';

// Model a root-owned installation and scratch parent on shared CI hosts.
// Everything within a temporary home keeps its actual owner and permissions.
export const mockHookHost = () => {
  if (hookFiles.lstatSync !== lstatSync) {
    return;
  }
  mock.method(hookFiles, 'lstatSync', (/** @type {string} */ path) => {
    const info = lstatSync(path);
    if (
      [tmpdir(), CLI_ENTRY, process.execPath].some(
        file =>
          file === path || file.startsWith(path === sep ? sep : path + sep)
      )
    ) {
      info.uid = 0;
      info.mode &= ~0o022;
    }
    return info;
  });
};
