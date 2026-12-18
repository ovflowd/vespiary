import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { minimalEnv, runCommand } from '#core/process.mjs';
import { runToFile } from '#sources/stream.mjs';

/** @import { FileRemote, SourceTools } from '#sources/types.d.ts' */

const FAKE = new URL('fake-remote.mjs', import.meta.url).pathname;
const REAL_SFTP = new URL('real-sftp.mjs', import.meta.url).pathname;

/**
 * Where this system's OpenSSH sftp-server is, which `sftp -D` talks to
 * without ssh, or undefined without one.
 */
export const SFTP_SERVER = [
  '/usr/lib/openssh/sftp-server',
  '/usr/lib/ssh/sftp-server',
  '/usr/libexec/sftp-server',
  '/usr/libexec/openssh/sftp-server',
].find(path => existsSync(path));

/** The ed25519 key the fake server offers. */
export const FAKE_HOST_KEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHVlc3BpYXJ5LXRlc3QtaG9zdC1rZXktMDAwMDAwMA';

/** A private key's shape: the fake only checks the PEM marker. */
export const FAKE_PRIVATE_KEY =
  '-----BEGIN OPENSSH PRIVATE KEY-----\nZmFrZQ==\n-----END OPENSSH PRIVATE KEY-----\n';

export const FAKE_PASSWORD = 'correct horse battery';

/**
 * `git -c` flags for a job's commit in a snapshot repository: a fixed author,
 * and none of the developer's own signing or hooks, which the source git's
 * environment does not keep out.
 */
export const TEST_COMMIT = [
  '-c',
  'user.name=t',
  '-c',
  'user.email=t@t',
  '-c',
  'commit.gpgSign=false',
  '-c',
  'core.hooksPath=/dev/null',
];

/**
 * The fake as one tool.
 *
 * @param {string} tool - The tool's name
 * @returns {string[]} Its argv prefix
 */
const bin = tool => [process.execPath, FAKE, tool];

/**
 * A fake server folder and the tools that reach it: every tool is
 * `fake-remote.mjs`, run by this Node.js.
 *
 * @param {{ fail?: string, locked?: string[] }} [options] - A tool that
 * should fail to connect, and server paths smbclient may not open
 * @returns {Promise<{ dir: string, log: string, tools: SourceTools, calls: () => Promise<{ tool: string, args: string[], env: string[] }[]>, [Symbol.asyncDispose]: () => Promise<void> }>}
 * The server folder, the call log and the tools
 */
export const createFakeRemote = async (options = {}) => {
  const base = await mkdtemp(join(tmpdir(), 'vespiary-remote-'));
  const dir = join(base, 'server');
  const log = join(base, 'calls.jsonl');
  await mkdir(dir);
  /** @type {Record<string, string>} */
  const env = {
    ...minimalEnv(process.env),
    FAKE_REMOTE_DIR: dir,
    FAKE_HOST_KEY,
    FAKE_PASSWORD,
    FAKE_REMOTE_LOG: log,
    ...(options.fail ? { FAKE_REMOTE_FAIL: options.fail } : {}),
    ...(options.locked
      ? { FAKE_REMOTE_LOCKED: JSON.stringify(options.locked) }
      : {}),
  };

  return {
    dir,
    log,
    tools: {
      run: runCommand,
      stream: runToFile,
      bin: {
        sftp: bin('sftp'),
        scp: bin('scp'),
        ssh: bin('ssh'),
        keyscan: bin('keyscan'),
        smbclient: bin('smbclient'),
      },
      env,
    },

    /**
     * Every call the tools received.
     *
     * @returns {Promise<{ tool: string, args: string[], env: string[] }[]>}
     * The calls, in order
     */
    async calls() {
      try {
        const text = await readFile(log, 'utf8');

        return text
          .trim()
          .split('\n')
          .filter(Boolean)
          .map(line => JSON.parse(line));
      } catch {
        return [];
      }
    },

    /**
     * Removes the server folder and the log.
     *
     * @returns {Promise<void>}
     */
    [Symbol.asyncDispose]: () => rm(base, { recursive: true, force: true }),
  };
};

/**
 * A file remote record pointing at the fake server, its key pinned.
 *
 * @param {Partial<FileRemote>} [fields] - Fields to override
 * @returns {FileRemote} The remote
 */
export const fakeRemote = (fields = {}) => {
  const [type = '', key = ''] = FAKE_HOST_KEY.split(' ');

  return {
    id: 'fr1',
    kind: 'sftp',
    name: 'box',
    host: 'files.example',
    port: null,
    user: 'agent',
    share: null,
    domain: null,
    root: '.',
    protection: 'encrypt',
    hostKey: {
      type,
      key,
      fingerprint: 'SHA256:x',
      pinnedAt: 0,
      pinnedBy: null,
    },
    auth: 'key',
    hasSecret: true,
    labels: [],
    createdAt: 0,
    updatedAt: 0,
    ...fields,
  };
};

/**
 * Tools whose sftp is OpenSSH's own, run against SFTP_SERVER in `dir`, for
 * the sftp kind's tests of what a real server does.
 *
 * @param {string} dir - The folder that plays the login folder
 * @returns {SourceTools} The tools; only sftp is real
 */
export const realSftpTools = dir => ({
  run: runCommand,
  stream: runToFile,
  bin: {
    sftp: [process.execPath, REAL_SFTP],
    scp: ['false'],
    ssh: ['false'],
    keyscan: ['false'],
    smbclient: ['false'],
  },
  env: {
    ...minimalEnv(process.env),
    REAL_SFTP_SERVER: String(SFTP_SERVER),
    REAL_SFTP_DIR: dir,
  },
});
