import { minimalEnv, runCommand } from '#core/process.mjs';

import { runToFile } from './stream.mjs';

/** @import { SourceTools } from './types.d.ts' */

/**
 * The system tools file remotes use: OpenSSH's `sftp`, `scp`, `ssh` and
 * `ssh-keyscan`, and Samba's `smbclient`, run with an argument array and the
 * non-secret part of the daemon's environment.
 *
 * @param {Partial<SourceTools>} [overrides] - Fakes, for tests
 * @returns {SourceTools} The tools
 */
export const createSourceTools = (overrides = {}) => ({
  run: overrides.run ?? runCommand,
  stream: overrides.stream ?? runToFile,
  bin: {
    sftp: ['sftp'],
    scp: ['scp'],
    ssh: ['ssh'],
    keyscan: ['ssh-keyscan'],
    smbclient: ['smbclient'],
    ...overrides.bin,
  },
  env: overrides.env ?? minimalEnv(process.env),
});
