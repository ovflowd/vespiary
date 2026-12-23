/**
 * Who serves the other end of a connection. The answer is about the accepted
 * connection itself, not about the port, so nobody can take the port between
 * the look and the request.
 */
import { readFile } from 'node:fs/promises';
import { isIPv6 } from 'node:net';
import { endianness, networkInterfaces } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';

import { IPV4_MAPPED_PREFIX } from '#core/constants.mjs';
import { unavailable } from '#core/errors.mjs';
import { formatHost, isLoopbackAddress } from '#core/net.mjs';
import { runCommand } from '#core/process.mjs';

import { ACCEPT_WAIT_MS, RUNTIME_PROBE_TIMEOUT_MS } from './constants.mjs';

/** @import { Socket } from 'node:net' */
/** @import { VespiaryError } from '#core/errors.mjs' */

/** @typedef {{ local: string, remote: string, listens: boolean, uid: number, inode: number }} SocketRow */
/** @typedef {{ server: string, client: string, port: number, own: boolean }} Link */
/** @typedef {{ here: boolean, uid: number | null }} ServerOwner */

/** The first 12 bytes of an IPv4 address in an IPv6 socket. */
const MAPPED = Buffer.from('00000000000000000000ffff', 'hex');

/** How long to wait before looking again for a connection being accepted. */
const LOOK_AGAIN_MS = 10;

/**
 * Looks without the connection before it counts as missing: the kernel lists
 * sockets in several reads, so one look can miss a row.
 */
const LOOKS_WITHOUT_ROW = 3;

/**
 * One spelling per address: IPv4 without its IPv6 prefix, IPv6 compressed.
 *
 * @param {string} address - An IP literal
 * @returns {string} The address as every comparison here writes it
 */
const plainAddress = address => {
  const [bare] = address.split('%');
  if (bare.startsWith(IPV4_MAPPED_PREFIX)) {
    return bare.slice(IPV4_MAPPED_PREFIX.length);
  }

  return isIPv6(bare)
    ? new URL(`http://[${bare}]`).hostname.slice(1, -1)
    : bare;
};

/**
 * Whether Node lists an address as this machine's. A connection to the second
 * address of a network card comes from its first, so its two ends differ.
 *
 * @param {string} address - The address, as `plainAddress` writes it
 * @returns {boolean} True when it does. It leaves out cards without a link
 */
const isListedAddress = address => {
  try {
    return Object.values(networkInterfaces())
      .flatMap(entries => entries ?? [])
      .some(entry => plainAddress(entry.address) === address);
  } catch {
    // A sandbox can keep them from the daemon.
    return false;
  }
};

/**
 * An address and port as text to compare, IPv6 in brackets.
 *
 * @param {string | undefined} address - An IP literal
 * @param {number | undefined} port - The port
 * @returns {string} `127.0.0.1:11434` or `[::1]:11434`
 */
const endpoint = (address, port) =>
  `${formatHost(plainAddress(address ?? ''))}:${port}`;

/**
 * Reads an endpoint of `/proc/net/tcp` or `tcp6`, which write each 32-bit
 * word of the address in the machine's byte order.
 *
 * @param {string} text - Such as `0100007F:2CAA`
 * @returns {string} The endpoint
 */
const readEndpoint = text => {
  const [address, port] = text.split(':');
  const bytes = Buffer.from(address, 'hex');
  if (endianness() === 'LE') {
    bytes.swap32();
  }

  const v4 = bytes.length === 4 || bytes.subarray(0, 12).equals(MAPPED);
  const plain = v4
    ? bytes.subarray(-4).join('.')
    : (bytes.toString('hex').match(/.{4}/g) ?? []).join(':');

  return endpoint(plain, Number.parseInt(port, 16));
};

/**
 * The TCP sockets on one local port, from the text of a `/proc/net` table. A
 * connection nobody accepted yet, or one its owner closed, has inode 0, and
 * its uid can then read as root's.
 *
 * @param {string} table - The table
 * @param {number} port - The local port
 * @returns {SocketRow[]} The sockets
 */
export const parseSockets = (table, port) => {
  const suffix = `:${port.toString(16).toUpperCase().padStart(4, '0')}`;

  return table
    .split('\n')
    .slice(1)
    .map(line => line.trim().split(/\s+/))
    .filter(fields => fields[1]?.endsWith(suffix))
    .map(fields => ({
      local: readEndpoint(fields[1]),
      remote: readEndpoint(fields[2]),
      listens: fields[3] === '0A',
      uid: Number(fields[7]),
      inode: Number(fields[9]) || 0,
    }));
};

/**
 * The TCP sockets of this network namespace on one local port.
 *
 * @param {number} port - The local port
 * @returns {Promise<SocketRow[]>} The sockets, none where `/proc` does not
 * list them
 */
const readSockets = async port => {
  const rows = [];
  for (const file of ['tcp', 'tcp6']) {
    try {
      const table = await readFile(`/proc/self/net/${file}`, 'latin1');
      rows.push(...parseSockets(table, port));
    } catch {
      // Not Linux, or a kernel without IPv6.
    }
  }

  return rows;
};

/**
 * Who holds the port of a connection whose other end is in no table: only
 * root can lead it into another network namespace, as a container's
 * published port does, and the port's holder is then the one who did.
 *
 * @param {SocketRow[]} rows - The sockets on the port
 * @param {string} server - The endpoint connected to
 * @returns {number | null} The uid, or null when it is not one user's
 */
export const portHolder = (rows, server) => {
  const port = server.slice(server.lastIndexOf(':'));
  const addresses = new Set([server, `0.0.0.0${port}`, `[::]${port}`]);
  const uids = new Set(
    rows
      .filter(row => row.listens && row.inode > 0 && addresses.has(row.local))
      .map(row => row.uid)
  );
  const [uid] = uids;

  return uids.size === 1 ? uid : null;
};

/**
 * Whose the server side of a connection is, from `/proc`. Every socket of
 * this machine is listed there whatever its address, so a server that is not
 * listed is on another machine, unless the address says otherwise.
 *
 * @param {Link} link - Both ends
 * @returns {Promise<ServerOwner>} Whether it is here, and the uid
 * @throws {VespiaryError} `E_UNAVAILABLE` when nobody accepts the connection:
 * a server that is down or too busy has no owner to judge
 */
const linuxOwner = async ({ server, client, port, own }) => {
  let missing = 0;
  const giveUpAt = Date.now() + ACCEPT_WAIT_MS;
  while (Date.now() < giveUpAt) {
    const rows = await readSockets(port);
    const ends = rows.filter(
      row => row.local === server && row.remote === client
    );
    const accepted = ends.find(row => row.inode > 0);
    if (accepted) {
      return { here: true, uid: accepted.uid };
    }

    missing = ends.length > 0 ? 0 : missing + 1;
    if (missing === LOOKS_WITHOUT_ROW) {
      return { here: own, uid: portHolder(rows, server) };
    }

    await sleep(LOOK_AGAIN_MS);
  }

  throw unavailable(`${server} accepts no connection`);
};

/**
 * Finds the owner of a connection's server side in `lsof -F un` output.
 *
 * @param {string} output - One field per line: `u501`, then its files' names
 * @param {{ server: string, client: string }} link - Both ends
 * @returns {number | null} The uid, or null when it is not listed
 */
export const parseLsof = (output, { server, client }) => {
  let uid = null;
  for (const line of output.split('\n')) {
    if (line.startsWith('u')) {
      uid = Number(line.slice(1));
    } else if (line === `n${server}->${client}`) {
      return uid;
    }
  }

  return null;
};

/**
 * The uid that accepted a connection, from `lsof`, which shows a daemon that
 * is not root only the sockets of its own user.
 *
 * @param {Link} link - Both ends
 * @returns {Promise<number | null>} The uid, or null when it does not show
 */
const macUid = async link => {
  const giveUpAt = Date.now() + ACCEPT_WAIT_MS;
  while (Date.now() < giveUpAt) {
    const { stdout } = await runCommand(
      '/usr/sbin/lsof',
      ['-nP', `-iTCP:${link.port}`, '-Fun'],
      { timeoutMs: RUNTIME_PROBE_TIMEOUT_MS }
    );
    const uid = parseLsof(stdout, link);
    if (uid !== null) {
      return uid;
    }

    await sleep(LOOK_AGAIN_MS);
  }

  return null;
};

/**
 * The name of a local user.
 *
 * @param {number} uid - The uid
 * @returns {Promise<string | null>} The name, or null without one
 */
export const userName = async uid => {
  const result = await runCommand('getent', ['passwd', String(uid)], {
    timeoutMs: RUNTIME_PROBE_TIMEOUT_MS,
  });

  return (result.code === 0 && result.stdout.split(':', 1)[0]) || null;
};

/**
 * Whether a connection's server is on this machine, and who runs it.
 *
 * @param {Pick<Socket, 'remoteAddress' | 'remotePort' | 'localAddress' | 'localPort'>} socket
 * - The connected socket
 * @param {string} [platform] - This machine's platform
 * @returns {Promise<ServerOwner>} Whether it is here, and the uid, null where
 * the system does not tell
 * @throws {VespiaryError} `E_UNAVAILABLE` when nobody accepts the connection
 */
export const serverOwner = async (
  { remoteAddress = '', remotePort = 0, localAddress = '', localPort },
  platform = process.platform
) => {
  const address = plainAddress(remoteAddress);
  /** @type {Link} */
  const link = {
    server: endpoint(remoteAddress, remotePort),
    client: endpoint(localAddress, localPort),
    port: remotePort,
    own:
      isLoopbackAddress(remoteAddress) ||
      address === plainAddress(localAddress) ||
      isListedAddress(address),
  };
  if (platform === 'linux') {
    return linuxOwner(link);
  }

  const uid = await (platform === 'darwin' && link.own ? macUid(link) : null);

  return { here: link.own, uid };
};

/**
 * Whether a socket that reads as root's may be somebody else's. That can only
 * be while the kernel has SMC, which it then lists among its protocols, and
 * only root can take it out again. Ask after the owner was read, so that the
 * answer holds for that look.
 *
 * @returns {Promise<boolean>} True while root's sockets cannot be told apart
 */
export const rootIsUncertain = async () => {
  try {
    const protocols = await readFile('/proc/self/net/protocols', 'latin1');

    return /^SMC6?\s/m.test(protocols);
  } catch {
    // Without the list only another system can be certain.
    return process.platform === 'linux';
  }
};
