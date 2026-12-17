import { MAX_LIST_ENTRIES } from './constants.mjs';
import { pathProblem } from './names.mjs';

/** @import { RemoteEntry } from './types.d.ts' */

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
export const permissionBits = letters =>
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
 * @returns {RemoteEntry[]} The entries, folders first
 */
export const parseLongListing = text =>
  finish(
    parseLongLines(text)
      .map(({ name, type, size }) => ({
        name: name.split('/').pop() ?? name,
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
