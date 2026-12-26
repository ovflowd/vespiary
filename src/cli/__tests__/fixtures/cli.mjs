import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';

import { socketDirectory } from '#test/temp.mjs';

import { main } from '../../index.mjs';

/** @import { Server } from 'node:http' */

/**
 * @typedef {object} CliResult
 * @property {number} code
 * @property {string} stdout
 * @property {string} stderr
 * @property {() => any} json   stdout parsed as JSON
 */

/**
 * Captures output and lets streaming tests observe it before the CLI exits.
 * @param {string[]} chunks - Captured output
 * @param {(text: string) => void} [onWrite] - Receives each chunk
 * @returns {Writable}
 */
function collector(chunks, onWrite) {
  return new Writable({
    write(chunk, _encoding, callback) {
      const text = String(chunk);
      chunks.push(text);
      onWrite?.(text);
      callback();
    },
  });
}

/**
 * Runs `vespiary <args>` in-process with captured, non-interactive streams;
 * with `terminal`, stdout and stderr say they are a terminal 200 columns wide.
 * @param {string[]} args
 * @param
 * {{ env?: Record<string, string | undefined>, stdin?: string, cwd?: string, interactive?: boolean, terminal?: boolean, onStdout?: (text: string) => void }}
 * [options]
 * @returns {Promise<CliResult>}
 */
export async function cli(args, options = {}) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const stdin = Object.assign(
    Readable.from(options.stdin === undefined ? [] : [options.stdin]),
    { isTTY: false }
  );
  const tty = options.terminal ? { isTTY: true, columns: 200 } : {};
  const code = await main(args, {
    stdin,
    stdout: Object.assign(collector(out, options.onStdout), tty),
    stderr: Object.assign(collector(err), tty),
    env: options.env ?? {},
    cwd: options.cwd ?? process.cwd(),
    interactive: options.interactive ?? false,
  });
  const stdout = out.join('');
  return {
    code,
    stdout,
    stderr: err.join(''),
    json() {
      return JSON.parse(stdout);
    },
  };
}

/**
 * A temp directory removed by the returned cleanup.
 * @param {string} [prefix]
 * @returns {Promise<{ dir: string; cleanup: () => Promise<void>; }>}
 */
export async function tempDir(prefix = 'vsp-cli-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/**
 * A home for a fake daemon. Root checks need the canonical path, so it is
 * short enough for the socket without a symlink.
 * @returns {Promise<{ dir: string; cleanup: () => Promise<void>; }>}
 */
export async function socketHome() {
  const { path, remove } = await socketDirectory(
    'd-',
    join('run', 'vespiary.sock')
  );
  return { dir: path, cleanup: remove };
}

/**
 * Report bind errors immediately, including a too-long socket path.
 * @param {Server} server - Fake daemon
 * @param {string} home - A home from `socketHome`
 */
export async function listenAtHome(server, home) {
  server.listen(join(home, 'run', 'vespiary.sock'));
  await once(server, 'listening');
}

/**
 * A directory of executable shell scripts to put first on PATH, so tests never
 * reach real tools.
 * @param {string} dir
 * @param {Record<string, string>} scripts name → script body (after the
 * shebang)
 * @returns {Promise<string>}
 */
export async function fakeBin(dir, scripts) {
  const bin = join(dir, 'bin');
  await mkdir(bin, { recursive: true, mode: 0o700 });
  await chmod(bin, 0o700);
  for (const [name, body] of Object.entries(scripts)) {
    const path = join(bin, name);
    await writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
    await chmod(path, 0o700);
  }
  return bin;
}
