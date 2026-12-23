import { once } from 'node:events';
import { BlockList, connect, isIP } from 'node:net';

import { IPV4_MAPPED_PREFIX } from './constants.mjs';

const WILDCARD_HOSTS = new Set(['', '0.0.0.0', '::']);

/**
 * A host as it goes before `:port`: IPv6 literals in brackets.
 *
 * @param {string} host - A host name or IP literal
 * @returns {string} The host, bracketed when it is an IPv6 literal
 */
export const formatHost = host => (host.includes(':') ? `[${host}]` : host);

/**
 * Whether a plain IP literal is a loopback address: 127.0.0.0/8 or ::1.
 *
 * @param {string} address - An IP literal, without brackets or a mapped prefix
 * @returns {boolean} True for loopback
 */
const isLoopbackIp = address =>
  isIP(address) === 4 ? address.startsWith('127.') : address === '::1';

/**
 * Whether a peer address or URL host is a loopback IP: IPv6 literals may be
 * bracketed and IPv4 ones mapped (`::ffff:127.0.0.1`).
 *
 * @param {string | undefined} address - The peer address or URL host
 * @returns {boolean} True for loopback
 */
export const isLoopbackAddress = address => {
  if (!address) {
    return false;
  }

  const unbracketed = address.replaceAll(/^\[|\]$/g, '');
  const plain = unbracketed.startsWith(IPV4_MAPPED_PREFIX)
    ? unbracketed.slice(IPV4_MAPPED_PREFIX.length)
    : unbracketed;

  return isLoopbackIp(plain);
};

/**
 * Whether a link is one Vespiary may pass on from a vendor's CLI or API:
 * https, without a user name or password, on one of the vendor's hosts or a
 * subdomain of one. Any other link could send people to another site. With
 * `exact`, only the hosts themselves count, on their own port: each is then
 * a host name with its port unless that is 443, as `URL.host` writes it.
 *
 * @param {URL} url - The parsed link
 * @param {readonly string[]} hosts - The vendor's hosts
 * @param {{ exact?: boolean }} [options] - Whether subdomains and other ports
 * are refused
 * @returns {boolean} True when it may be shown
 */
export const isVendorUrl = (url, hosts, { exact = false } = {}) =>
  url.protocol === 'https:' &&
  !url.username &&
  !url.password &&
  hosts.some(host =>
    exact
      ? url.host === host
      : url.hostname === host || url.hostname.endsWith(`.${host}`)
  );

/**
 * The URL a process on this machine uses to reach an API listening on
 * `host:port`: a wildcard bind is reached over loopback.
 *
 * @param {string} host - The address the API binds
 * @param {number} port - The port the API listens on
 * @returns {string} The base URL, without a trailing slash
 */
export const localUrl = (host, port) => {
  const local = WILDCARD_HOSTS.has(host) ? '127.0.0.1' : host;

  return `http://${formatHost(local)}:${port}`;
};

/**
 * Whether something accepts connections on a unix socket (a missing or stale
 * socket file does not).
 *
 * @param {string} path - The socket file
 * @returns {Promise<boolean>} True when a connection succeeds
 */
export const socketAnswers = async path => {
  const probe = connect(path);

  try {
    await once(probe, 'connect');

    return true;
  } catch {
    return false;
  } finally {
    probe.destroy();
  }
};

/**
 * A matcher for networks.
 *
 * @param {readonly string[]} ranges - Networks as `address/bits`
 * @returns {(address: string) => boolean} Whether an IP literal, with or
 * without a zone (`%eth0`), is in one of them
 */
export const inNetworks = ranges => {
  const list = new BlockList();
  for (const range of ranges) {
    const [address = '', bits] = range.split('/');
    list.addSubnet(
      address,
      Number(bits),
      isIP(address) === 4 ? 'ipv4' : 'ipv6'
    );
  }

  return address => {
    const [plain = ''] = address.split('%');
    const version = isIP(plain);

    return version !== 0 && list.check(plain, version === 4 ? 'ipv4' : 'ipv6');
  };
};
