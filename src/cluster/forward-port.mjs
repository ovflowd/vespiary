import { readFile } from 'node:fs/promises';

import { unavailable } from '#core/errors.mjs';

import { FORWARD_PORT, FORWARD_RETRY_MAX_MS } from './constants.mjs';

/** The kernel's tables of TCP sockets, which show the user of each. */
const TABLES = ['/proc/net/tcp', '/proc/net/tcp6'];

/** A listening socket, in those tables. */
const LISTENING = '0A';

/**
 * The addresses there that take what goes to 127.0.0.1: that one, and all
 * addresses, of either family.
 */
const TAKES_LOOPBACK = new Set([
  '0100007F',
  '00000000',
  '0000000000000000FFFF00000100007F',
  '00000000000000000000000000000000',
]);

/**
 * Reads one of the tables.
 *
 * @param {string} path - The table
 * @returns {Promise<string>} Its text, empty where there is none, such as
 * without IPv6
 */
const readTable = async path => {
  try {
    const text = await readFile(path, 'utf8');

    return text;
  } catch {
    return '';
  }
};

/**
 * Whether a primary's address is a node's end of the SSH connection between
 * them.
 *
 * @param {string} url - The address
 * @returns {boolean} True when it is
 */
export const isForwardUrl = url => {
  const parsed = URL.parse(url);

  return (
    parsed?.hostname === '127.0.0.1' && Number(parsed.port) === FORWARD_PORT
  );
};

/**
 * How long a node may wait before it tries its primary again. At its own end
 * of the SSH connection a try costs nothing, and the primary may have needed
 * half a minute to bring that back.
 *
 * @param {string} url - The primary's address
 * @param {number} maxMs - The longest wait for any other address
 * @returns {number} The longest wait
 */
export const longestWait = (url, maxMs) =>
  isForwardUrl(url) ? Math.min(maxMs, FORWARD_RETRY_MAX_MS) : maxMs;

/**
 * Another user who has a node's end of the SSH connection. That can happen
 * while it is down, and they would get the node's token. sshd listens there as
 * the node's own user. Root may too: it can read the token anyway.
 *
 * @param {string} tables - The text of the kernel's tables
 * @param {number | undefined} own - The uid of the node's user
 * @returns {number | undefined} Their uid, if there is one
 */
export const strangerOn = (tables, own) => {
  const hex = FORWARD_PORT.toString(16).toUpperCase().padStart(4, '0');

  return tables
    .split('\n')
    .flatMap(line => {
      const [, local = '', , state, , , , uid] = line.trim().split(/\s+/);
      const [address = '', port] = local.split(':');

      return state === LISTENING && port === hex && TAKES_LOOPBACK.has(address)
        ? [Number(uid)]
        : [];
    })
    .find(uid => uid !== 0 && uid !== own);
};

/**
 * Throws when another user of this machine would get what this node sends to
 * its primary.
 *
 * @param {string} url - The primary's address
 * @returns {Promise<void>}
 */
export const assertOwnForward = async url => {
  if (!isForwardUrl(url)) {
    return;
  }

  const tables = await Promise.all(TABLES.map(readTable));
  const stranger = strangerOn(tables.join('\n'), process.getuid?.());

  if (stranger !== undefined) {
    throw unavailable(
      `port ${FORWARD_PORT} on this machine belongs to another user (uid ${stranger}) and not to the primary's SSH connection, so nothing was sent there`
    );
  }
};
