import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';

import { METADATA_ADDRESSES } from '#core/constants.mjs';
import { invalid } from '#core/errors.mjs';

/** @import { IncomingMessage } from 'node:http' */
/** @import { LookupFunction } from 'node:net' */
/** @import { FetchLike } from '#git/types.d.ts' */

const reserved = [
  '0.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '2001::/23',
  '2001:db8::/32',
  '2002::/16',
  '3fff::/20',
];

const permanent = [
  ...METADATA_ADDRESSES,
  '0.0.0.0/8',
  '224.0.0.0/3',
  'ff00::/8',
  '::/128',
];

/**
 * Build a Node address matcher from CIDR rules.
 * @param {string[]} rules - Literal networks
 * @returns {BlockList} Matcher for IPv4 and IPv6
 */
const networks = rules => {
  const filter = new BlockList();
  for (const rule of rules) {
    const [address = '', width] = rule.split('/');
    const family = isIP(address);
    if (
      family &&
      width !== undefined &&
      /^\d+$/.test(width) &&
      Number(width) <= (family === 4 ? 32 : 128)
    ) {
      filter.addSubnet(address, Number(width), family === 4 ? 'ipv4' : 'ipv6');
    }
  }
  return filter;
};

const privateRanges = networks(reserved);
const deniedRanges = networks(permanent);
const globalV6 = networks(['2000::/3']);
const privateV6 = networks(['fc00::/7', '::1/128']);
const ipv4Mapped = networks(['::ffff:0:0/96']);

/**
 * Check a destination after DNS resolution, before opening a socket.
 * @param {string} hostname - Requested host
 * @param {string} address - Resolved address
 * @param {string[]} allow - Administrator's private hosts and networks
 * @returns {boolean} Whether this address can be used
 */
export const addressAllowed = (hostname, address, allow) => {
  const version = isIP(address);
  const family = version === 4 ? 'ipv4' : 'ipv6';
  if (
    !version ||
    deniedRanges.check(address, family) ||
    (version === 6 && ipv4Mapped.check(address, family))
  ) {
    return false;
  }
  if (
    !privateRanges.check(address, family) &&
    (version === 4 || globalV6.check(address, family))
  ) {
    return true;
  }
  if (version === 6 && !privateV6.check(address, family)) {
    return false;
  }
  return (
    allow.includes(hostname.toLowerCase()) ||
    networks(allow).check(address, family)
  );
};

/**
 * A git host origin and optional installation path.
 * @param {string} value - User-supplied URL
 * @returns {URL} Validated target
 */
export const targetUrl = value => {
  const url = URL.parse(value);
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw invalid(
      'Use an HTTPS git host URL without credentials, query parameters or a fragment'
    );
  }
  return url;
};

/**
 * Read a bounded API response, excluding redirects.
 * @param {IncomingMessage} response - HTTPS response
 * @returns {Promise<Response>} Fetch-compatible result
 */
const readResponse = async response => {
  const status = response.statusCode ?? 502;
  const headers = new Headers();
  for (const [key, value] of Object.entries(response.headers)) {
    if (value !== undefined) {
      headers.set(key, String(value));
    }
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) {
      throw invalid('Git host response is too large');
    }
    chunks.push(chunk);
  }
  return new Response(
    [204, 205, 304].includes(status)
      ? null
      : Buffer.concat(chunks).toString('utf8'),
    { status, headers }
  );
};

/**
 * `node:https` names no client, and GitHub refuses a request without a name.
 * @param {ConstructorParameters<typeof Headers>[0]} headers - Those of the caller
 * @returns {Record<string,string>} The same with a user agent
 */
const requestHeaders = headers => ({
  'user-agent': 'vespiary',
  ...Object.fromEntries(new Headers(headers)),
});

/**
 * Connect to a checked DNS answer and preserve the original TLS name.
 * @param {string[]} allow - Admin-controlled private network allow-list
 * @returns {FetchLike} HTTPS client for git host requests
 */
export const guardedFetch = allow => async (value, init) => {
  const url = URL.parse(String(value));
  if (!url || url.protocol !== 'https:' || url.username || url.password) {
    throw invalid('Invalid git host endpoint');
  }
  const name = url.hostname.replaceAll(/^\[|\]$/g, '').replace(/\.$/, '');
  const signal = init?.signal ?? AbortSignal.timeout(20_000);
  signal.throwIfAborted();
  const addresses = await lookup(name, { all: true });
  signal.throwIfAborted();
  if (
    !addresses.length ||
    addresses.some(({ address }) => !addressAllowed(name, address, allow))
  ) {
    throw invalid('Git host address is blocked by the private network policy');
  }
  const first = addresses[0];
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: init?.method,
        headers: requestHeaders(init?.headers),
        agent: false,
        signal,
        rejectUnauthorized: true,
        /**
         * Use only the address checked against the policy.
         * @param {string} _host - URL hostname
         * @param {Parameters<LookupFunction>[1]} _opts - Node resolver options
         * @param {Parameters<LookupFunction>[2]} done - Lookup completion
         */
        lookup(_host, _opts, done) {
          // Before this returns, nobody handles a connection that fails at once.
          if (_opts.all) {
            process.nextTick(done, null, addresses);
          } else {
            process.nextTick(done, null, first.address, first.family);
          }
        },
      },
      async response => {
        if (
          response.statusCode &&
          response.statusCode >= 300 &&
          response.statusCode < 400 &&
          // Not a redirect: the answer to a conditional request.
          response.statusCode !== 304 &&
          init?.redirect !== 'manual'
        ) {
          response.destroy();
          reject(invalid('Git host redirected the request'));
          return;
        }
        try {
          const answer = await readResponse(response);
          resolve(answer);
        } catch (error) {
          reject(error);
        }
      }
    );
    req.on('error', reject);
    req.end(init?.body);
  });
};
