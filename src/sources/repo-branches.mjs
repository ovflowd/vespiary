import { invalid } from '#core/errors.mjs';
import { minimalEnv, runCommand } from '#core/process.mjs';
import { scrubText } from '#core/scrub.mjs';
import { shownGit } from '#executor/git-said.mjs';
import { accountSecret, httpsToken, transportFor } from '#git/credentials.mjs';
import { apiBase, authHeader } from '#git/hosts.mjs';
import { knownSecrets } from '#git/known-secrets.mjs';
import {
  mintInstallationToken,
  revokeInstallationToken,
} from '#git/minting.mjs';
import { parseRemote, safeRemote } from '#git/remote.mjs';
import { prepareTransport } from '#git/transport.mjs';

import { findRepo, listingKind } from './account-repos.mjs';
import { LS_REMOTE_TIMEOUT_MS } from './constants.mjs';
import { listBranches, parseLsRemote } from './repos.mjs';

/** @import { GitImportDeps } from './git-import.mjs' */
/** @import { GitAccountRecord } from '#git/types.d.ts' */
/** @import { BranchList } from './types.d.ts' */

/**
 * The branches of a repository typed by URL, with git itself and the
 * account's credential: for SSH keys and hosts without an API, and as the
 * connection test of every Git host.
 *
 * @param {GitImportDeps} deps - Services, host access and the home
 * @param {GitAccountRecord} account - The account
 * @param {string} url - The repository's URL
 * @returns {Promise<BranchList>} The branches and the default
 */
const lsRemoteBranches = async (deps, account, url) => {
  const secret = await accountSecret(deps.services, account);
  if (!safeRemote(url, knownSecrets(account, secret))) {
    throw invalid('unsafe repository URL');
  }
  const repo = parseRemote(url);

  if (!repo) {
    throw invalid(`${scrubText(url)} is not a git URL Vespiary can reach`);
  }

  if (repo.host !== account.host) {
    throw invalid(
      `${scrubText(url)} is not on ${account.host}, ${account.label}'s host`
    );
  }

  const { transport, checkCurrent } = await transportFor(deps, account, repo);
  const prepared = await prepareTransport(deps.home, transport);

  try {
    await checkCurrent?.();
    const result = await runCommand(
      deps.host.git ?? 'git',
      ['ls-remote', '--symref', '--', url, 'HEAD', 'refs/heads/*'],
      {
        env: {
          ...minimalEnv(process.env),
          GIT_TERMINAL_PROMPT: '0',
          // The daemon can have been started in a repository jobs work in.
          GIT_DIR: '/dev/null',
          ...prepared.env,
        },
        timeoutMs: LS_REMOTE_TIMEOUT_MS,
      }
    );

    if (result.code !== 0) {
      const password = transport?.kind === 'https' ? transport.password : null;
      const said = (result.error ?? result.stderr).trim();
      throw invalid(
        `git could not read ${scrubText(url)} with ${account.label}: ${shownGit(scrubText(said, Infinity, password), 'fetch')}`
      );
    }

    return parseLsRemote(result.stdout);
  } finally {
    await prepared.dispose();
  }
};

/**
 * A repository's branches and default branch: from the host's API when the
 * account lists repositories, else with `git ls-remote` on the URL given.
 *
 * @param {GitImportDeps} deps - Services, host access and the home
 * @param {string} idOrLabel - The account
 * @param {string} repo - `owner/repo`, GitLab's id, or a URL
 * @returns {Promise<BranchList>} The branches and the default
 */
export const repoBranches = async (deps, idOrLabel, repo) => {
  const account = await deps.services.git.getAccount(idOrLabel);
  const kind = listingKind(account);

  if (!kind || repo.includes(':')) {
    return lsRemoteBranches(deps, account, repo);
  }

  const found = await findRepo(deps, account.id, repo);
  let api;
  /** @type {(() => Promise<void>) | null} */
  let release = null;

  if (kind === 'github-app') {
    const apiUrl = /** @type {string} */ (apiBase(account));
    const privateKey = await accountSecret(deps.services, account);
    const minted = await mintInstallationToken(
      deps.host,
      { apiUrl, appId: String(account.appId), privateKey },
      { path: found.path, permissions: { metadata: 'read' } }
    );
    api = {
      fetch: deps.host.fetch,
      base: apiUrl,
      auth: `Bearer ${minted.token}`,
    };
    /**
     * Revokes the token minted for this listing.
     *
     * @returns {Promise<void>}
     */
    release = () => revokeInstallationToken(deps.host, apiUrl, minted.token);
  } else {
    const { token, apiHost } = await httpsToken(deps, account);
    api = {
      fetch: apiHost.fetch,
      base: /** @type {string} */ (apiBase(account)),
      auth: authHeader(account, token),
    };
  }

  try {
    const branches = await listBranches(api, { kind, repo: found });

    return { branches, defaultBranch: found.defaultBranch };
  } finally {
    await release?.();
  }
};
