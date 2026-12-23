import { MAX_LIST_ENTRIES } from './constants.mjs';
import { pathProblem } from './names.mjs';

/** @import { RemoteEntry, RemoteStat } from './types.d.ts' */

// type and perms, links (`?` from sftp), owner, group, size, three date
// fields, then the name, which may hold spaces; sftp prints it as the full
// path.
const LONG_LINE =
  /^([dlbcps-])([rwxsStT-]{9})[.+@]?\s+\S+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+\S+\s(.+)$/u;

// The bit each of the nine permission letters stands for.
const PERMISSION_BITS = [
  0o400, 0o200, 0o100, 0o040, 0o020, 0o010, 0o004, 0o002, 0o001,
];

// "  name   D   0  Thu Dec 17 12:00:00 2026": name, attributes, size, date.
const SMB_LINE =
  /^ {2}(.+?)\s+([A-Z]*)\s+(\d+)\s+\w{3} \w{3}\s+\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/u;

// `NT_STATUS_NOT_A_REPARSE_POINT readlink on file \site\a.txt`: why
// smbclient's `readlink` found no link.
const READLINK_FAILED = /^(NT_STATUS_\w+) readlink on /u;

// `\site\current -> releases/r1`: `readlink` found a link.
const READLINK_TARGET = /^\\.* -> /u;

// Any other error smbclient printed, such as `allinfo`'s.
const SMB_ERROR = /^(NT_STATUS_\w+) /u;

// `attributes: DA (30)`: `allinfo`'s DOS attributes, the last in hex.
const SMB_ATTRIBUTES = /^attributes: .*\(([0-9a-f]+)\)$/iu;

// The statuses that say a path, or a folder above it, does not exist.
const SMB_ABSENT = new Set([
  'NT_STATUS_OBJECT_NAME_NOT_FOUND',
  'NT_STATUS_OBJECT_PATH_NOT_FOUND',
  'NT_STATUS_NO_SUCH_FILE',
]);

const SMB_DIRECTORY = 0x10;
const SMB_REPARSE_POINT = 0x400;

/**
 * The type of an entry from the first letter of its mode.
 *
 * @param {string} letter - `d`, `l`, `-` or another
 * @returns {RemoteEntry['type']} The type
 */
const typeOf = letter => {
  if (letter === 'd') {
    return 'dir';
  }

  if (letter === 'l') {
    return 'link';
  }

  return letter === '-' ? 'file' : 'other';
};

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * A name as sftp prints it, with letters outside ASCII as octal bytes. What
 * else it writes that way stays, such as a line break or bytes that are not
 * UTF-8: no such name is copied.
 *
 * @param {string} name - The printed name
 * @returns {string} The name on the server
 */
export const sftpName = name => {
  try {
    return name.replaceAll(/(?:\\[23][0-7]{2})+/gu, bytes =>
      UTF8.decode(
        Uint8Array.from(bytes.split('\\').slice(1), byte =>
          Number.parseInt(byte, 8)
        )
      )
    );
  } catch {
    return name;
  }
};

/**
 * Sorts folders first, then by name, and caps the list.
 *
 * @param {RemoteEntry[]} entries - The entries
 * @returns {RemoteEntry[]} The sorted entries
 */
const finish = entries =>
  entries
    .toSorted(
      (a, b) =>
        Number(b.type === 'dir') - Number(a.type === 'dir') ||
        a.name.localeCompare(b.name)
    )
    .slice(0, MAX_LIST_ENTRIES);

/**
 * Whether a listed name is one to show: not `.`/`..`, and a name Vespiary
 * could copy.
 *
 * @param {string} name - The name
 * @returns {boolean} True to keep it
 */
const usable = name =>
  name !== '.' && name !== '..' && pathProblem(name) === null;

/**
 * The permission bits of an `ls -l` mode such as `rw-r-----`: `s` and `t`
 * count as execute, `S` and `T` do not; setuid, setgid and sticky are left
 * out.
 *
 * @param {string} letters - The nine permission letters
 * @returns {number} The mode, 0 to 0o777
 */
const permissionBits = letters =>
  PERMISSION_BITS.reduce((mode, bit, index) => {
    const letter = letters[index] ?? '-';

    return letter === '-' || letter === 'S' || letter === 'T'
      ? mode
      : mode | bit;
  }, 0);

/**
 * Parses each line of `ls -l` output as printed: the name in full (sftp
 * prints the folder it listed before it, `ls -ld` the path it was given), a
 * link's ` -> target` dropped. Lines that are no entry, such as sftp's echoed
 * `sftp>` commands, are skipped. Nothing is filtered or capped.
 *
 * @param {string} text - The output
 * @returns {(RemoteEntry & { mode: number })[]} The entries, in order
 */
export const parseLongLines = text => {
  /** @type {(RemoteEntry & { mode: number })[]} */
  const entries = [];

  for (const line of text.split('\n')) {
    const match = LONG_LINE.exec(line.trimEnd());

    if (!match) {
      continue;
    }

    const [, letter = '-', letters = '', size = '0', rawName = ''] = match;
    const type = typeOf(letter);
    const name = type === 'link' ? rawName.replace(/ -> .*$/u, '') : rawName;

    entries.push({
      name,
      type,
      size: Number(size),
      mode: permissionBits(letters),
    });
  }

  return entries;
};

/**
 * Parses `ls -la` output, from sftp or a remote shell, into a folder's
 * entries by their own names.
 *
 * @param {string} text - The output
 * @param {(name: string) => string} [nameOf] - Reads a printed name
 * @returns {RemoteEntry[]} The entries, folders first
 */
export const parseLongListing = (text, nameOf = name => name) =>
  finish(
    parseLongLines(text)
      .map(({ name, type, size }) => ({
        name: nameOf(name.split('/').pop() ?? name),
        type,
        size,
      }))
      .filter(entry => usable(entry.name))
  );

/**
 * Parses smbclient's `ls` output.
 *
 * @param {string} text - The output
 * @returns {RemoteEntry[]} The entries, folders first
 */
export const parseSmbListing = text => {
  /** @type {RemoteEntry[]} */
  const entries = [];

  for (const line of text.split('\n')) {
    const match = SMB_LINE.exec(line.trimEnd());

    if (!match) {
      continue;
    }

    const [, name = '', attributes = '', size = '0'] = match;

    if (usable(name)) {
      entries.push({
        name,
        type: attributes.includes('D') ? 'dir' : 'file',
        size: Number(size),
      });
    }
  }

  return finish(entries);
};

/**
 * @typedef {object} SmbAnswers
 * @property {string | null} readlink - The status `readlink` failed with
 * @property {number | null} attributes - The attributes `allinfo` read
 * @property {boolean} linked - `readlink` printed a target
 * @property {boolean} absent - An error said the path does not exist
 * @property {boolean} failed - Another error
 */

/**
 * Reads smbclient's answers to `readlink` then `allinfo` for one path.
 *
 * @param {string} text - The answers
 * @returns {SmbAnswers} What they said
 */
const readSmbAnswers = text => {
  /** @type {SmbAnswers} */
  const answers = {
    readlink: null,
    attributes: null,
    linked: false,
    absent: false,
    failed: false,
  };

  for (const line of text.split('\n').map(each => each.trimEnd())) {
    const notLink = READLINK_FAILED.exec(line)?.[1];
    const error = SMB_ERROR.exec(line)?.[1];
    const attributes = SMB_ATTRIBUTES.exec(line)?.[1];

    if (notLink) {
      answers.readlink = notLink;
    } else if (error) {
      answers.absent ||= SMB_ABSENT.has(error);
      answers.failed ||= !SMB_ABSENT.has(error);
    } else if (READLINK_TARGET.test(line)) {
      answers.linked = true;
    } else if (attributes) {
      answers.attributes = Number.parseInt(attributes, 16);
    }
  }

  return answers;
};

/**
 * What one path is, from smbclient's answers to `readlink` then `allinfo`
 * for it: a link where `readlink` shows a target or `allinfo` a reparse
 * point, a folder or a file where `readlink` found none and `allinfo` read
 * its attributes, missing where both say so, and `other` for anything else,
 * such as a file it may not open, which a check never takes for missing.
 *
 * @param {string} text - The answers
 * @returns {RemoteStat | null} What it is, or null when it does not exist
 */
export const parseSmbStat = text => {
  const { readlink, attributes, linked, absent, failed } = readSmbAnswers(text);

  if (linked || ((attributes ?? 0) & SMB_REPARSE_POINT) !== 0) {
    return { type: 'link' };
  }

  if (
    readlink === 'NT_STATUS_NOT_A_REPARSE_POINT' &&
    attributes !== null &&
    !failed
  ) {
    return { type: (attributes & SMB_DIRECTORY) === 0 ? 'file' : 'dir' };
  }

  if (absent && attributes === null && SMB_ABSENT.has(readlink ?? '')) {
    return null;
  }

  return { type: 'other' };
};
