/**
 * What a program in the Git jail needs to reach a host like the daemon does: the
 * proxy, and the certificates it trusts besides the system's. A variable or
 * setting can name any file or folder. The jail gets copies of the certificates
 * there, and nothing else.
 */
import { createHash } from 'node:crypto';
import { opendir, readdir, realpath, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import { conflict, isVespiaryError } from '#core/errors.mjs';
import { quoteData } from '#core/text.mjs';

import { ETC_NETWORK } from './git-jail-command.mjs';
import { fixedFile, takeWrites, within } from './git-jail-fixed.mjs';
import { expanded, keepCopy, readChecked } from './git-jail-settings.mjs';

/** @import { Stats } from 'node:fs' */
/** @import { GitConfigPair } from './types.d.ts' */

/** Variables with a proxy or the certificates to trust. */
const NETWORK_ENV = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_USE_ENV_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
];

/** Variables and settings that name a file, and those that name folders. */
const FILE = /^(?:NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|http\..*sslcainfo)$/;
const FOLDERS = /^(?:SSL_CERT_DIR|http\..*sslcapath)$/;

/** How certificates are named. In a folder, these come first, and only these
 * lose the write access of others. */
const CERTIFICATE_NAME = /\.(?:pem|crt|cert?)$|^[\da-f]{8}\.\d+$/i;
const CERTIFICATES =
  /-----BEGIN ((?:TRUSTED |X509 )?CERTIFICATE)-----[ \t\r\n]*[A-Za-z\d+/][A-Za-z\d+/= \t\r\n]*-----END \1-----/g;

/** Those of all public authorities take up about 250 KiB. */
const MAX_BYTES = 4 * 1024 * 1024;

/** Nothing is there in a jail, unlike at a path that was refused. */
const NOWHERE = '/nonexistent';

/** How many reasons one setting gives. */
const REASONS_MAX = 10;

/** So many entries of a folder are listed. The system's has about 450. */
const ENTRIES_MAX = 50_000;

/** So many files are read. With more others than that, the rest is left. */
const FILES_MAX = 1000;

/** How long the copy of a folder is used again: a push asks Git several times. */
const FRESH_MS = 5000;

/** @type {Map<string, { stamp: string, until: number, copy: Promise<Copied> }>} */
const freshCopies = new Map();

/** @type {Promise<unknown>} The copy of a folder that was asked for last */
let lastCopy = Promise.resolve();

/**
 * @typedef {object} Copied
 * @property {string} [place] - The copy, if there was a certificate
 * @property {string[]} refused - What was left out though it can have one
 * @property {string[]} without - What has none, which programs pass over, too
 */

/**
 * @typedef {object} Found
 * @property {string} [place] - What the jail has for a name, if anything
 * @property {boolean} [shown] - Whether every jail shows it anyway
 * @property {string} [why] - Why something is missing there
 * @property {boolean} [minor] - Whether that only matters if nothing else is there
 */

/**
 * @param {string} path - Without links
 * @returns {boolean} Whether every jail with a network shows it
 */
const inSystem = path =>
  ['/usr', ...ETC_NETWORK].some(place => within(place, path));

/**
 * @param {string} path - An absolute path
 * @param {{ home: string, kind?: 'file' | 'folder', closes?: boolean }} options
 * - The home of the daemon's user, what the path leads to, and whether others
 * lose their write access in the home
 * @returns {Promise<{ file: string, info: Stats } | null>} What is there
 */
const follow = async (path, { home, kind, closes = true }) => {
  if (closes) {
    await takeWrites(home, path);
  }
  const top = await realpath(home).catch(() => home);
  const { file, info, foreign } = await fixedFile(path, { home: top, kind });
  if (foreign) {
    throw conflict(`${foreign} belongs to another user`);
  }
  return file && info ? { file, info } : null;
};

/**
 * @param {{ file: string, info: Stats }} found - A file, checked
 * @returns {Promise<Buffer>} The certificates in it, and nothing else
 */
const certificatesIn = async ({ file, info }) => {
  const text = await readChecked(file, info, MAX_BYTES);
  const blocks = text.toString('latin1').match(CERTIFICATES) ?? [];
  return Buffer.from(blocks.map(block => `${block}\n`).join(''));
};

/**
 * @param {{ file: string, info: Stats }} found - A file, checked
 * @param {string} copies - A closed folder for copies
 * @returns {Promise<Copied>} A copy of the certificates in it, if any
 */
const copyFile = async (found, copies) => {
  const certificates = await certificatesIn(found);
  if (!certificates.length) {
    return { refused: [], without: [] };
  }
  const name = createHash('sha256').update(certificates).digest('hex');
  const place = await keepCopy(certificates, copies, `certificates-${name}`);
  return { place, refused: [], without: [] };
};

/**
 * @param {string} path - What could not be followed
 * @param {unknown} error - What went wrong
 * @returns {string} The reason, in words nobody takes for the answer of a host
 */
const reason = (path, error) =>
  isVespiaryError(error) ? error.message : `${path} cannot be read`;

/**
 * @param {string} folder - A folder, checked
 * @returns {Promise<{ names: string[], others: number, more: boolean }>} The
 * files and links there, those named like certificates first, how many other
 * entries, and whether there are more than are listed
 */
const listFolder = async folder => {
  const named = [];
  const rest = [];
  let others = 0;
  let more = false;
  const entries = await opendir(folder);
  for await (const entry of entries) {
    more = named.length + rest.length + others === ENTRIES_MAX;
    if (more) {
      break;
    }
    if (!entry.isFile() && !entry.isSymbolicLink()) {
      others += 1;
    } else if (CERTIFICATE_NAME.test(entry.name)) {
      named.push(entry.name);
    } else {
      rest.push(entry.name);
    }
  }
  return { names: [...named.toSorted(), ...rest.toSorted()], others, more };
};

/**
 * @param {string} folder - A folder, checked
 * @param {string} home - The home of the daemon's user
 * @returns {Promise<{ certificates: [name: string, text: Buffer][] } & Copied>}
 * The certificates by the names of their files, and what is left out
 */
const readFolder = async (folder, home) => {
  const { names, others, more } = await listFolder(folder);
  /** @type {[name: string, text: Buffer][]} */
  const certificates = [];
  const reasons = [];
  let empty = 0;
  let elsewhere = 0;
  let looked = 0;
  for (const name of names) {
    // What cannot be read takes no place from a file that can.
    const read = certificates.length + empty;
    if (read === FILES_MAX || looked - read > FILES_MAX) {
      break;
    }
    looked += 1;
    const path = join(folder, name);
    try {
      const closes = CERTIFICATE_NAME.test(name);
      const found = await follow(path, { home, closes });
      const text = await (found ? certificatesIn(found) : null);
      if (text?.length) {
        certificates.push([name, text]);
      } else {
        empty += 1;
      }
    } catch (error) {
      const end = await stat(path).catch(() => null);
      if (end && !end.isFile()) {
        elsewhere += 1;
      } else {
        reasons.push(`${name}: ${reason(path, error)}`);
      }
    }
  }
  const unread = names.length - looked;
  const odd = others + elsewhere;
  return {
    certificates,
    refused: [
      ...(reasons.length
        ? [`${reasons.length} refused, such as ${reasons[0]}`]
        : []),
      ...(unread ? [`${unread} after the first ${looked} files`] : []),
      ...(more ? [`everything after the first ${ENTRIES_MAX} entries`] : []),
    ],
    without: [
      ...(empty ? [`${empty} without a certificate`] : []),
      ...(odd ? [`${odd} not a plain file`] : []),
    ],
  };
};

/**
 * Copies the certificates of a folder into one of the daemon, under the names
 * they had: OpenSSL finds them by these.
 *
 * @param {string} folder - The folder, checked
 * @param {{ home: string, copies: string }} places - The home of the daemon's
 * user, and a closed folder for copies
 * @param {Promise<unknown>} before - The copy before this one. Each removes what
 * is not its own, so there is one at a time
 * @returns {Promise<Copied>} The folder with the copies, if any
 */
const copyFolder = async (folder, { home, copies }, before) => {
  await Promise.allSettled([before]);
  const { certificates, ...left } = await readFolder(folder, home);
  if (!certificates.length) {
    return left;
  }
  const hash = createHash('sha256');
  for (const [name, text] of certificates) {
    hash.update(`${name}\0${text.length}\0`).update(text);
  }
  const place = join(copies, `certificates-${hash.digest('hex')}`);
  for (const [name, text] of certificates) {
    await keepCopy(text, place, name);
  }
  // Nothing else gets in with them, such as what a crash left there.
  const names = new Set(certificates.map(([name]) => name));
  const there = await readdir(place);
  for (const name of there.filter(entry => !names.has(entry))) {
    await rm(join(place, name), { recursive: true, force: true });
  }
  return { place, ...left };
};

/**
 * As `copyFolder`, but the same copy for some seconds after it was made, as long
 * as the folder itself is the same. What is in the copy was checked. Only the
 * owner of a certificate can change it in place, which counts after that time.
 *
 * @param {{ file: string, info: Stats }} found - The folder, checked
 * @param {{ home: string, copies: string }} places - As for `copyFolder`
 * @returns {Promise<Copied>} The folder with the copies, if any
 */
const copyFolderOnce = async ({ file, info }, { home, copies }) => {
  const stamp = [home, info.dev, info.ino, info.ctimeMs].join(' ');
  const key = `${copies}\0${file}`;
  const known = freshCopies.get(key);
  if (known?.stamp === stamp && Date.now() < known.until) {
    return known.copy;
  }
  const copy = copyFolder(file, { home, copies }, lastCopy);
  lastCopy = copy;
  const fresh = { stamp, until: Infinity, copy };
  freshCopies.set(key, fresh);
  try {
    const copied = await copy;
    return copied;
  } finally {
    fresh.until = Date.now() + FRESH_MS;
  }
};

/**
 * @param {string} name - A file or folder that a variable or setting names
 * @param {'file' | 'folder'} kind - Which of the two
 * @param {{ home: string, copies: string }} places - As for `copyFolder`
 * @returns {Promise<Found>} What the jail has for it
 */
const certificatesAt = async (name, kind, { home, copies }) => {
  try {
    if (!isAbsolute(name)) {
      throw conflict(`${name} needs a full path`);
    }
    const found = await follow(name, { home, kind });
    if (!found) {
      return { why: `${name} is not there`, minor: true };
    }
    if (inSystem(found.file)) {
      return { place: found.file, shown: true };
    }
    const { place, refused, without } = await (kind === 'folder'
      ? copyFolderOnce(found, { home, copies })
      : copyFile(found, copies));
    if (place && !refused.length) {
      return { place };
    }
    const state = place ? 'is not complete' : 'has no certificates in PEM form';
    const left = [...refused, ...(place ? [] : without)].join('; ');
    return {
      place,
      why: `${name} ${state}${left && `, left out: ${left}`}`,
      minor: !refused.length,
    };
  } catch (error) {
    // In a container, the system's own files can seem to be somebody else's.
    return isAbsolute(name) && inSystem(resolve(name))
      ? { place: name, shown: true }
      : { why: reason(name, error) };
  }
};

/**
 * @param {string} key - A variable or setting
 * @param {string} value - What it says
 * @param {'file' | 'folder'} kind - What it names
 * @param {{ env: Record<string, string>, copies: string }} options - The
 * command's environment, and a closed folder for copies
 * @returns {Promise<{ text: string, shows: string[], refused: string[] }>} What
 * it says in the jail, the copies that takes, and why something is missing
 */
const inJail = async (key, value, kind, { env, copies }) => {
  const setting = key.startsWith('http.');
  let whole = value;
  if (setting) {
    const read = await expanded(value, env).catch(() => value);
    // The rest of an optional name has no full path. Git would look for it in the
    // checkout, where it is a file of a job.
    whole = (read ?? '').replace(/^:\(optional\)/, '');
  }
  const home = env.HOME ?? '/';
  // OpenSSL takes a list of folders, and skips what is empty.
  const names = kind === 'folder' ? whole.split(':') : [whole];
  /** @type {(Found & { text: string })[]} */
  const all = [];
  for (const name of names.filter(Boolean)) {
    const found = await certificatesAt(name, kind, { home, copies });
    const text = found.place ?? join(NOWHERE, resolve('/', name));
    all.push({ ...found, text });
  }
  // Without a name, as for an optional file that is not there, Git takes the
  // setting as not set.
  const none = value && (setting ? `:(optional)${NOWHERE}` : NOWHERE);
  const given = all.some(({ place }) => place);
  return {
    text: all.map(({ text }) => text).join(':') || none,
    shows: all.flatMap(({ place, shown }) => (place && !shown ? place : [])),
    refused: all.flatMap(({ why, minor }) =>
      minor && given ? [] : (why ?? [])
    ),
  };
};

/**
 * @param {string} key - A variable or setting
 * @param {string[]} refused - Why something is missing there
 * @returns {string} The first reasons, each in one line whoever named the files
 */
const explain = (key, refused) => {
  const more = refused.length - REASONS_MAX;
  return [
    ...refused.slice(0, REASONS_MAX).map(why => quoteData(why).slice(1, -1)),
    ...(more > 0 ? [`and ${more} more`] : []),
  ]
    .map(why => `warning: not in Git's sandbox, ${key}: ${why}\n`)
    .join('');
};

/**
 * Works out the variables and settings for hosts. A certificate that the jail
 * does not get is missing there: a program that needs it says so, and trusts
 * nobody instead.
 *
 * @param {Record<string, string>} env - The command's environment
 * @param {string} copies - A closed folder for copies
 * @param {GitConfigPair[]} [settings] - The user's settings for the network
 * @returns {Promise<{ env: Record<string, string>, pairs: GitConfigPair[], read: string[], missing: string }>}
 * The variables, the settings, the copies, and why something is missing
 */
export const networkNeeds = async (env, copies, settings = []) => {
  const variables = NETWORK_ENV.filter(name => env[name]);
  /** @type {GitConfigPair[]} */
  const named = [];
  const read = new Set();
  /** @type {Map<string, ReturnType<typeof inJail>>} One value, asked once */
  const asked = new Map();
  let missing = '';
  for (const [key, value] of [
    ...variables.map(name => [name, env[name]]),
    ...settings,
  ]) {
    const kind = FOLDERS.test(key) ? 'folder' : 'file';
    if (kind === 'file' && !FILE.test(key)) {
      named.push([key, value]);
      continue;
    }
    // A variable and a setting can say the same and mean another thing.
    const id = `${key.startsWith('http.')} ${kind} ${value}`;
    const answer = asked.get(id) ?? inJail(key, value, kind, { env, copies });
    asked.set(id, answer);
    const { text, shows, refused } = await answer;
    named.push([key, text]);
    shows.forEach(place => read.add(place));
    missing += explain(key, refused);
  }
  return {
    env: Object.fromEntries(named.slice(0, variables.length)),
    pairs: named.slice(variables.length),
    read: [...read],
    missing,
  };
};
