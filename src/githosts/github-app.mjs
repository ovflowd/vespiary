import { invalid } from '#core/errors.mjs';
import { hostRequest } from '#git/http.mjs';
import { appInfo, appJwt } from '#git/minting.mjs';

import { targetOf } from './adapters.mjs';
import { capability, permissions } from './catalogue.mjs';

/** @import { HostTarget, Selection, Connection, Grant } from './types.d.ts' */
/** @import { HostDeps } from '#git/types.d.ts' */

/**
 * Confirm permission levels across the installations returned by GitHub.
 * @param {string[]} required - Catalogue entries
 * @param {Record<string,unknown>[]} installations - Granted permissions
 * @returns {Grant['status']} Evidence of the selected permission
 */
const appGrant = (required, installations) => {
  if (!installations.length) {
    return 'unverified';
  }
  const confirmed = installations.every(grant =>
    required.every(entry => {
      const [name, level] = entry.split('=');
      return grant[name] === 'write' || grant[name] === level;
    })
  );
  return confirmed ? 'granted' : 'missing';
};

/**
 * Map each selected operation to the application's approved permissions.
 * @param {Selection} selected - Desired access
 * @param {any[]} active - Active installations
 * @returns {Grant[]} Current grants
 */
const appGrants = (selected, active) => {
  return capability.options.flatMap(group => {
    const access = selected[group];
    if (!access) {
      return [];
    }
    const required = permissions('github', 'app', group, access);
    const status = appGrant(
      required,
      active.map(entry => entry.permissions)
    );
    return [
      {
        capability: group,
        access,
        status,
        source: /** @type {const} */ ('reported'),
      },
    ];
  });
};

/**
 * Verify a GitHub App and inspect the grants approved for its installations.
 * @param {HostDeps} host - Guarded host transport
 * @param {HostTarget} target - GitHub installation
 * @param {{appId:string,privateKey:string,selected:Selection}} input - App and desired permissions
 * @returns {Promise<Connection>} Inspected grant set
 */
export const inspectApp = async (
  host,
  target,
  { appId, privateKey, selected }
) => {
  const { apiUrl, baseUrl } = targetOf(target);
  const fetch = host.fetch;
  const app = { apiUrl, appId, privateKey };
  const verifiedAt = host.now();
  const identity = await appInfo({ ...host, fetch }, app);
  if (identity.slug === '[redacted]') {
    throw invalid('GitHub returned no valid app identity');
  }
  const jwt = appJwt(appId, privateKey, verifiedAt);
  const response = await hostRequest(
    fetch,
    `${apiUrl}/app/installations?per_page=100`,
    { token: jwt }
  );
  const entries =
    response.status === 200 &&
    Array.isArray(response.body) &&
    !response.headers.get('link')?.includes('rel="next"')
      ? response.body
      : [];
  const active = entries.filter(row => row?.permissions && !row.suspended_at);
  const grants = appGrants(selected, active);
  const needs = /** @type {Selection} */ (
    Object.fromEntries(
      grants
        .filter(grant => grant.status === 'missing')
        .map(grant => [grant.capability, grant.access])
    )
  );
  return {
    auth: 'app',
    baseUrl,
    selection: selected,
    needs,
    requestedAt: Object.keys(needs).length ? verifiedAt : null,
    inspection: {
      login: identity.slug,
      expiresAt: null,
      verifiedAt,
      repositories: null,
      organizations: entries.length
        ? new Set(
            active
              .filter(entry => entry.account?.type === 'Organization')
              .map(entry => entry.account.id)
          ).size
        : null,
      scopes: null,
      grants,
    },
  };
};
