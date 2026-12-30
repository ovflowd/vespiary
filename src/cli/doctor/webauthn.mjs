import { isIP } from 'node:net';

import { LOOPBACK_LISTEN_HOSTS } from '../constants.mjs';

/** @import { Check, Listen } from '../types.d.ts' */

/**
 * @typedef {Listen & { trustProxy?: boolean | string | string[] }} ServedAt
 * Where the API listens, and the proxies it believes
 */

/**
 * The same suffix rule browsers apply: the relying party id is the origin's
 * host or a parent domain of it.
 *
 * @param {string} rpId - The relying party id
 * @param {string} host - The origin's host
 * @returns {boolean} True when the rpId covers the host
 */
const rpIdMatches = (rpId, host) => host === rpId || host.endsWith(`.${rpId}`);

/**
 * Why passkeys cannot work from an origin.
 *
 * @param {string} origin - A dashboard origin
 * @param {string | null} rpId - The relying party id
 * @returns {string[]} The problems, none when it works
 */
const originFailures = (origin, rpId) => {
  const url = new URL(origin);
  const failures = [];

  if (url.protocol === 'http:' && url.hostname !== 'localhost') {
    failures.push(
      `${origin} is plain http: browsers only allow passkeys on HTTPS or http://localhost`
    );
  }

  if (isIP(url.hostname.replaceAll(/^\[|\]$/g, ''))) {
    failures.push(`${origin} uses an IP address; passkeys need a domain`);
  }

  if (rpId && !rpIdMatches(rpId, url.hostname)) {
    failures.push(`dashboard.rpId ${rpId} does not cover ${origin}`);
  }

  return failures;
};

/**
 * Settings that work but leave the dashboard unreachable or inconsistent.
 *
 * @param {{ origins: string[], publicUrl: string | null, listen: ServedAt }}
 * options - The origins, the public URL and the listen address
 * @returns {string[]} The warnings
 */
const originWarnings = ({ origins, publicUrl, listen }) => {
  const warnings = [];

  if (
    publicUrl &&
    origins.length > 0 &&
    !origins.includes(new URL(publicUrl).origin)
  ) {
    warnings.push(
      `instance.publicUrl ${publicUrl} is not in dashboard.origins`
    );
  }

  if (origins.length === 0 && !LOOPBACK_LISTEN_HOSTS.has(listen.host)) {
    warnings.push(
      `listening on ${listen.host} with no dashboard.origins: put HTTPS in front and set them (vespiary config add dashboard.origins https://...)`
    );
  }

  const behindProxy = [...origins, publicUrl].some(url =>
    url?.startsWith('https://')
  );

  // The daemon serves plain HTTP, so HTTPS is a proxy's.
  if (behindProxy && ![listen.trustProxy].flat().some(Boolean)) {
    warnings.push(
      "HTTPS ends at a proxy that listen.trustProxy does not name: set it (or VESPIARY_TRUST_PROXY) to the proxy's address, or everybody behind it shares one sign-in limit"
    );
  }

  return warnings;
};

/**
 * WebAuthn only works from a secure context (HTTPS, or http://localhost) and
 * with an rpId that is a domain covering every origin.
 *
 * @param
 * {{ dashboard: { rpId: string | null, origins: string[] }, instance: { publicUrl: string | null } }}
 * settings - The dashboard and instance settings
 * @param {ServedAt} listen - The API's listen address
 * @returns {Check} A fail, warn or ok check
 */
export const webauthnCheck = (settings, listen) => {
  const { rpId, origins } = settings.dashboard;
  const failures = [
    ...(rpId && isIP(rpId)
      ? [`dashboard.rpId ${rpId} is an IP address; passkeys need a domain name`]
      : []),
    ...origins.flatMap(origin => originFailures(origin, rpId)),
  ];
  const check = { id: 'webauthn', label: 'passkey origins' };

  if (failures.length) {
    return { ...check, status: 'fail', detail: failures.join('; ') };
  }

  const warnings = originWarnings({
    origins,
    publicUrl: settings.instance.publicUrl,
    listen,
  });

  if (warnings.length) {
    return { ...check, status: 'warn', detail: warnings.join('; ') };
  }

  const where = origins.length
    ? origins.join(', ')
    : `http://localhost:${listen.port} (SSH tunnel or a local browser)`;

  return { ...check, status: 'ok', detail: where };
};
