// Part of the root helper of `vespiary install system-updates`, which the
// install copies beside it: runs its commands, and downloads a Node.js
// release and checks it, its SHASUMS256.txt against the release keys the
// install copied and the tarball against that file. Imports nothing but
// Node.js itself.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** @import { ReadableStream } from 'node:stream/web' */
/** @import { HelperDeps } from './system-helper.mjs' */

/** Where Node.js releases and their signed checksums are. */
export const NODE_DIST = 'https://nodejs.org/dist';

/** The largest files a Node.js update downloads, in bytes. */
const MAX_TARBALL_BYTES = 256 * 1024 * 1024;
const MAX_SUMS_BYTES = 64 * 1024;
const MAX_SIGNATURE_BYTES = 16 * 1024;
const MAX_KEYRING_BYTES = 1024 * 1024;

/** How long one download, and unpacking the tarball, may take. */
const NODE_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const NODE_UNPACK_TIMEOUT_MS = 10 * 60_000;

const GPGV = '/usr/bin/gpgv';
const TAR = '/bin/tar';

/** The most output kept in the result; all of it goes to the journal. */
const OUTPUT_TAIL_CHARS = 2000;

/**
 * gpgv's status keywords that refuse a signature even when it exits 0: a
 * revoked key still yields VALIDSIG, as apt's gpgv method knows.
 */
const REFUSED_STATUS = Object.freeze([
  'BADSIG',
  'ERRSIG',
  'NO_PUBKEY',
  'REVKEYSIG',
]);

/**
 * The environment of every apt command: a fixed PATH, no prompts, English
 * output, and needrestart only listing what to restart, so it never restarts
 * the daemon that is waiting on this run.
 *
 * @returns {NodeJS.ProcessEnv} The environment
 */
export const aptEnv = () => ({
  PATH: '/usr/sbin:/usr/bin:/sbin:/bin',
  DEBIAN_FRONTEND: 'noninteractive',
  APT_LISTCHANGES_FRONTEND: 'none',
  NEEDRESTART_MODE: 'l',
  LC_ALL: 'C',
});

/**
 * Runs a command with the apt environment, passing its output on to the
 * journal and keeping its tail; past its time limit it is stopped.
 *
 * @param {string[]} argv - The command
 * @param {{ timeoutMs: number }} options - Its time limit
 * @returns {Promise<{ code: number, output: string }>} Its exit code (1 when
 * a signal or the limit stopped it, 127 when it could not start) and output
 * tail
 */
export const runLogged = (argv, options) => {
  const [command = '', ...args] = argv;
  /** @type {PromiseWithResolvers<{ code: number, output: string }>} */
  const { promise, resolve } = Promise.withResolvers();
  const child = spawn(command, args, {
    env: aptEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let tail = '';
  /**
   * Keeps the end of the output and passes it on.
   *
   * @param {NodeJS.WriteStream} stream - Where it goes
   * @returns {(chunk: Buffer) => void} The listener
   */
  const keep = stream => chunk => {
    stream.write(chunk);
    tail = `${tail}${chunk.toString('utf8')}`.slice(-OUTPUT_TAIL_CHARS);
  };
  const timer = setTimeout(() => {
    tail = `${tail}\n(stopped after ${options.timeoutMs / 60_000} minutes)`;
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 10_000).unref();
  }, options.timeoutMs);

  child.stdout.on('data', keep(process.stdout));
  child.stderr.on('data', keep(process.stderr));
  child.on('error', error => {
    clearTimeout(timer);
    resolve({ code: 127, output: error.message });
  });
  child.on('close', code => {
    clearTimeout(timer);
    resolve({ code: code ?? 1, output: tail.trim() });
  });

  return promise;
};

/**
 * The OpenPGP keys of an ASCII-armored file, as the binary keyring gpgv
 * reads; text outside the key blocks and their checksum lines are left out.
 *
 * @param {string} text - The armored keys
 * @returns {Buffer} The keyring
 */
export const dearmor = text => {
  /** @type {Buffer[]} */
  const keys = [];
  let data = null;
  let body = false;

  for (const raw of text.split('\n')) {
    const line = raw.trim();

    if (line === '-----BEGIN PGP PUBLIC KEY BLOCK-----') {
      data = '';
      body = false;
    } else if (line === '-----END PGP PUBLIC KEY BLOCK-----' && data) {
      keys.push(Buffer.from(data, 'base64'));
      data = null;
    } else if (data !== null && !body) {
      // Armor headers, such as Comment:, end at the first empty line.
      body = line === '';
    } else if (data !== null && !line.startsWith('=')) {
      data += line;
    }
  }

  if (keys.length === 0) {
    throw new Error('the release keys file holds no key');
  }

  return Buffer.concat(keys);
};

/**
 * Reads the release keys the install copied, which must be the owner's and
 * writable by no one else, through one handle opened without following a
 * link.
 *
 * @param {string} path - The keys file
 * @param {Pick<HelperDeps, 'owner'>} deps - Who must own it
 * @returns {Promise<Buffer>} The keyring
 */
export const readKeyring = async (path, deps) => {
  let handle;

  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new Error(`cannot open the Node.js release keys ${path}`);
  }

  await using opened = handle;
  const info = await opened.stat();

  if (
    !info.isFile() ||
    info.uid !== deps.owner ||
    (info.mode & 0o022) !== 0 ||
    info.size > MAX_KEYRING_BYTES
  ) {
    throw new Error(`${path} must be root's alone`);
  }

  const text = await opened.readFile('utf8');

  return dearmor(text);
};

/**
 * The checksum SHASUMS256.txt lists for a file, from its one line for it.
 *
 * @param {string} sums - The checksums
 * @param {string} file - The file name
 * @returns {string} The hex SHA-256
 */
export const listedChecksum = (sums, file) => {
  const lines = sums
    .split('\n')
    .filter(line => line.length === 66 + file.length)
    .filter(line => line.slice(66) === file)
    .filter(line => /^[0-9a-f]{64} {2}$/.test(line.slice(0, 66)));

  if (lines.length !== 1) {
    throw new Error(`SHASUMS256.txt lists no one checksum for ${file}`);
  }

  return /** @type {string} */ (lines[0]).slice(0, 64);
};

/**
 * The hex SHA-256 of a file.
 *
 * @param {string} path - The file
 * @returns {Promise<string>} Its digest
 */
export const sha256File = async path => {
  const hash = createHash('sha256');

  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
  }

  return hash.digest('hex');
};

/**
 * Whether gpgv's output shows a good signature by a key in the keyring: its
 * `[GNUPG:]` status lines, and only those, hold VALIDSIG and GOODSIG (or
 * EXPKEYSIG, a key that expired since it signed) and none that refuses it.
 *
 * @param {{ code: number, output: string }} verified - gpgv's exit code and
 * output
 * @returns {boolean} True when the signature is good
 */
const signatureGood = ({ code, output }) => {
  const status = new Set(
    output
      .split('\n')
      .filter(line => line.startsWith('[GNUPG:] '))
      .map(line => line.split(' ')[1])
  );

  return (
    code === 0 &&
    status.has('VALIDSIG') &&
    (status.has('GOODSIG') || status.has('EXPKEYSIG')) &&
    !REFUSED_STATUS.some(keyword => status.has(keyword))
  );
};

/**
 * Downloads a URL into a new file only root reads, refusing more bytes than
 * the limit and stopping after the download time limit. It goes straight to
 * the host: no proxy is used.
 *
 * @param {string} url - The URL
 * @param {string} path - The file, which must not exist
 * @param {number} maxBytes - The most it may be
 * @returns {Promise<void>}
 */
export const downloadFile = async (url, path, maxBytes) => {
  let response;

  try {
    response = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(NODE_DOWNLOAD_TIMEOUT_MS),
    });
  } catch (error) {
    const { cause, message } = /** @type {Error & { cause?: any }} */ (error);

    throw new Error(`${url}: ${cause?.code ?? cause?.message ?? message}`, {
      cause: error,
    });
  }

  if (!response.ok || !response.body) {
    throw new Error(`${url} answered ${response.status}`);
  }

  let size = 0;
  const limit = new Transform({
    /**
     * Passes a chunk on while the file stays within the limit.
     *
     * @param {Buffer} chunk - The chunk
     * @param {BufferEncoding} _encoding - Unused
     * @param {(error: Error | null, chunk?: Buffer) => void} done - Passes it
     * @returns {void}
     */
    transform(chunk, _encoding, done) {
      size += chunk.length;
      done(size > maxBytes ? new Error(`${url} is too large`) : null, chunk);
    },
  });
  const body = Readable.fromWeb(/** @type {ReadableStream} */ (response.body));

  await pipeline(
    body,
    limit,
    createWriteStream(path, { flags: 'wx', mode: 0o600 })
  );
};

/**
 * Downloads a release's checksums, their signature and its Linux tarball,
 * and checks them: the checksums signed by one of the release keys, the
 * tarball's checksum the one they list for it.
 *
 * @param {{ version: string, arch: string, staging: string, keyring: Buffer }}
 * release - The release, where to download it and the keys
 * @param {HelperDeps} deps - The system
 * @returns {Promise<string>} The checked tarball
 */
export const fetchRelease = async (release, deps) => {
  const { version, arch, staging } = release;
  const base = `${NODE_DIST}/v${version}`;
  const file = `node-v${version}-linux-${arch}.tar.xz`;
  const sums = join(staging, 'SHASUMS256.txt');
  const signature = join(staging, 'SHASUMS256.txt.sig');
  const tarball = join(staging, file);
  const keyring = join(staging, 'release-keys.gpg');
  const home = join(staging, 'gnupg');

  await deps.download(`${base}/SHASUMS256.txt`, sums, MAX_SUMS_BYTES);
  await deps.download(
    `${base}/SHASUMS256.txt.sig`,
    signature,
    MAX_SIGNATURE_BYTES
  );
  await writeFile(keyring, release.keyring, { flag: 'wx', mode: 0o600 });
  await mkdir(home, { mode: 0o700 });

  const verified = await deps.run(
    [
      GPGV,
      '--homedir',
      home,
      '--keyring',
      keyring,
      '--status-fd',
      '1',
      signature,
      sums,
    ],
    { timeoutMs: 60_000 }
  );

  if (!signatureGood(verified)) {
    throw new Error(
      `SHASUMS256.txt of Node.js ${version} is not signed by a Node.js release key: ${verified.output}`
    );
  }

  await using handle = await open(sums, constants.O_RDONLY);
  const text = await handle.readFile('utf8');
  const expected = listedChecksum(text, file);

  await deps.download(`${base}/${file}`, tarball, MAX_TARBALL_BYTES);

  const actual = await sha256File(tarball);

  if (actual !== expected) {
    throw new Error(
      `${file} does not match its signed checksum (${actual}, not ${expected})`
    );
  }

  return tarball;
};

/**
 * Unpacks a checked tarball into the staging folder, owned by root, and
 * checks the binary in it answers the version.
 *
 * @param {{ tarball: string, staging: string, name: string, version: string }}
 * release - The tarball, the staging folder, the release folder's name and
 * version
 * @param {HelperDeps} deps - The system
 * @returns {Promise<string>} The unpacked release folder
 */
export const unpackRelease = async (release, deps) => {
  const unpacked = join(release.staging, 'unpacked');

  await mkdir(unpacked, { mode: 0o755 });

  const untar = await deps.run(
    [
      TAR,
      '-xJf',
      release.tarball,
      '-C',
      unpacked,
      '--no-same-owner',
      '--no-same-permissions',
    ],
    { timeoutMs: NODE_UNPACK_TIMEOUT_MS }
  );

  if (untar.code !== 0) {
    throw new Error(`tar exited ${untar.code}: ${untar.output}`);
  }

  const entries = await readdir(unpacked);

  if (entries.length !== 1 || entries[0] !== release.name) {
    throw new Error(`the tarball does not hold just ${release.name}`);
  }

  const built = join(unpacked, release.name);
  const probe = await deps.run([join(built, 'bin', 'node'), '--version'], {
    timeoutMs: 60_000,
  });

  if (probe.code !== 0 || probe.output.trim() !== `v${release.version}`) {
    throw new Error(
      `the unpacked node answers ${probe.output.trim() || `exit ${probe.code}`}, not v${release.version}`
    );
  }

  return built;
};
