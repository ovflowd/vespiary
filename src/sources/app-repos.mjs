import { z } from 'zod';

import { unavailable } from '#core/errors.mjs';
import { accountSecret } from '#git/credentials.mjs';
import { apiBase } from '#git/hosts.mjs';
import { expectOk, hostRequest } from '#git/http.mjs';
import { appJwt, mintedToken, revokeInstallationToken } from '#git/minting.mjs';

import { MAX_INSTALLATIONS, PAGE_SIZE } from './constants.mjs';
import { listRepos } from './repos.mjs';

/** @import { GitImportDeps, HostRepo } from './types.d.ts' */
/** @import { GitAccountRecord } from '#git/types.d.ts' */

const installationPage = z.array(z.object({ id: z.number().int() }));

/**
 * Every repository each of a GitHub App's installations was given. Each
 * installation's token is minted for listing only and revoked right after.
 *
 * @param {GitImportDeps} deps - Services and host access
 * @param {GitAccountRecord} account - A `github-app` account
 * @returns {Promise<HostRepo[]>} The repositories
 */
export const appRepos = async (deps, account) => {
  const apiUrl = /** @type {string} */ (apiBase(account));
  const privateKey = await accountSecret(deps.services, account);
  const jwt = appJwt(String(account.appId), privateKey, deps.host.now());
  /** @type {{ id: number }[]} */
  const installations = [];

  for (let page = 1; installations.length < MAX_INSTALLATIONS; page++) {
    const found = await hostRequest(
      deps.host.fetch,
      `${apiUrl}/app/installations?per_page=${PAGE_SIZE}&page=${page}`,
      { token: jwt }
    );
    const listed = installationPage.safeParse(
      expectOk(found, 'list the App installations').body
    );
    if (!listed.success) {
      throw unavailable('GitHub returned an invalid installation listing');
    }
    const pageItems = listed.data;
    installations.push(...pageItems);

    if (pageItems.length < PAGE_SIZE) {
      break;
    }
  }

  /** @type {HostRepo[]} */
  const repos = [];

  for (const installation of installations.slice(0, MAX_INSTALLATIONS)) {
    const minted = await hostRequest(
      deps.host.fetch,
      `${apiUrl}/app/installations/${installation.id}/access_tokens`,
      {
        method: 'POST',
        token: jwt,
        body: { permissions: { metadata: 'read' } },
      }
    );
    const token = mintedToken(
      expectOk(minted, 'mint a listing token').body?.token,
      jwt
    );

    try {
      const accessible = await listRepos(
        { fetch: deps.host.fetch, base: apiUrl, auth: `Bearer ${token}` },
        'github-app'
      );
      repos.push(...accessible);
    } finally {
      await revokeInstallationToken(deps.host, apiUrl, token);
    }
  }

  return repos.toSorted((a, b) => a.path.localeCompare(b.path));
};
