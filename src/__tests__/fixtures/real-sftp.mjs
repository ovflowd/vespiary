#!/usr/bin/env node
// Runs OpenSSH's own sftp against a local sftp-server (`sftp -D`) where the sftp transport would
// reach a server over ssh: the ssh options and the destination are dropped, the batch file is kept.
//   REAL_SFTP_SERVER  the sftp-server binary
//   REAL_SFTP_DIR     the folder it starts in, which plays the login folder
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const batch = String(args[args.indexOf('-b') + 1]);
const result = spawnSync(
  'sftp',
  ['-D', String(process.env.REAL_SFTP_SERVER), '-b', batch],
  {
    cwd: process.env.REAL_SFTP_DIR,
    env: { PATH: process.env.PATH ?? '', LC_ALL: 'C' },
    stdio: 'inherit',
    timeout: 60_000,
  }
);

process.exit(result.status ?? 1);
