import { invalid } from '#core/errors.mjs';
import { PROJECT_TOKENS } from '#services/git-project.mjs';
import { publicView } from '#services/git.mjs';

import { signInExpiry } from './credentials.mjs';
import { resolveAccount } from './grant.mjs';
import { installationBase, installationRepository } from './hosts.mjs';
import { parseRemote } from './remote.mjs';

/** @import { Project, Services } from '#services/types.d.ts' */

/**
 * @import {
 *   GitAccount,
 *   GitAccountRecord,
 *   JobTools,
 *   JobToolsTarget,
 * } from './types.d.ts'
 */

/**
 * What an account's last test records when it can mint each CLI's token: the
 * GitHub App's permission, or the GitLab token's scope, with how to say it.
 */
const GRANTS = Object.freeze({
  gh: {
    scope: 'pull_requests:write',
    text: 'the Pull requests: read and write permission',
  },
  glab: {
    scope: 'api',
    text: 'the api scope, which creating project access tokens needs',
  },
});

/** What a GitHub account that is not an App or a token is, in words. */
const GITHUB_KINDS = /** @type {Record<string, string>} */ ({
  oauth: 'a GitHub sign-in',
  cli: 'a gh sign-in',
});

/**
 * Whether an account is of a kind that can mint the short-lived token gh or
 * glab get in a job.
 *
 * @param {GitAccount} account - The account
 * @returns {boolean} True for a GitHub App, or a GitLab token, OAuth or
 * glab account
 */
export const toolsMintable = account =>
  (!account.connection || account.connection.legacyTools === true) &&
  (account.method === 'github-app' ||
    (account.hostType === 'gitlab' &&
      (account.method === 'token' ||
        account.method === 'oauth' ||
        account.method === 'cli')));

/**
 * Why an account of a kind that mints no token cannot give jobs gh or glab.
 *
 * @param {GitAccount} account - The account
 * @returns {string} The reason, one clause
 */
const kindReason = account => {
  if (account.connection) {
    return 'This connection is used by the daemon';
  }
  if (account.method === 'ssh') {
    return `${account.label} is an SSH key, which reaches git only`;
  }

  if (account.hostType === 'github') {
    const what = GITHUB_KINDS[account.method] ?? 'a personal access token';

    return `${account.label} is ${what}, which would give jobs all of its access`;
  }

  if (account.hostType === 'gitea') {
    return `${account.label} is on Gitea or Forgejo, where Vespiary mints no job tokens`;
  }

  return `${account.label} is a plain git account, with no API to mint job tokens`;
};

/**
 * Which CLI the jobs of a project cloned with an account can get: gh with a
 * GitHub App, glab with a GitLab token, unless the account's last test found
 * it without the permission or scope that token needs, or, for a GitLab
 * sign-in, read none. Anything else would hand jobs a long-lived credential,
 * so it gets neither.
 *
 * @param {GitAccount} account - The account
 * @returns {JobTools} The CLI, or why there is none
 */
export const jobTools = account => {
  if (!toolsMintable(account)) {
    return { cli: null, reason: kindReason(account), fix: 'connect' };
  }

  const cli = account.method === 'github-app' ? 'gh' : 'glab';
  const grant = GRANTS[cli];
  const scopes = account.lastCheck?.scopes;
  if (Array.isArray(scopes) && !scopes.includes(grant.scope)) {
    return {
      cli: null,
      reason: `${account.label}'s last test found it without ${grant.text}`,
      fix: 'grant',
    };
  }

  // A device sign-in asks for no api scope unless told to, so only a test
  // that read the token's scopes shows it can create the token.
  if (
    !Array.isArray(scopes) &&
    (account.method === 'oauth' || account.method === 'cli')
  ) {
    return {
      cli: null,
      reason: `${account.label} is a GitLab sign-in, and no test has shown it has the api scope`,
      fix: 'test',
    };
  }

  return { cli, reason: null, fix: null };
};

/**
 * A host without its port: a repository's SSH port does not make it
 * another host.
 *
 * @param {string} host - `host` or `host:port`
 * @returns {string} The host name
 */
const hostOnly = host => host.replace(/:\d+$/, '');

/**
 * Which CLI a project's jobs can get with the account it resolves to: none
 * without a remote repository, which uses no account, nor with an account
 * that mints no token or is of another host, else what the account mints.
 *
 * @param {JobToolsTarget} resolution
 * - The account the project resolves to, and its repository
 * @returns {JobTools} The CLI, or why there is none
 */
export const projectJobTools = ({ account, repo }) => {
  if (!repo) {
    return {
      cli: null,
      reason:
        'the project has no remote repository, so its jobs use no git account',
      fix: null,
    };
  }

  if (!account) {
    return {
      cli: null,
      reason: `no account is mapped, and ${repo.host} has no default account`,
      fix: 'connect',
    };
  }

  if (
    toolsMintable(account) &&
    hostOnly(account.host) !== hostOnly(repo.host)
  ) {
    return {
      cli: null,
      reason: `${account.label} is an account on ${account.host}, and the repository is on ${repo.host}`,
      fix: 'connect',
    };
  }

  return jobTools(account);
};

/**
 * What a refusal of gh or glab for a project's jobs says.
 *
 * @param {string} reason - Why its account mints no token for them
 * @returns {string} The message
 */
const jobToolsRefusal = reason =>
  `gh/glab in jobs need a GitHub App, or a GitLab token that can create project access tokens: ${reason}`;

/**
 * Refuses gh or glab for a project's jobs when the account it resolves to
 * cannot mint their token for its repository, saying why.
 *
 * @param {JobToolsTarget} resolution
 * - The account the project resolves to, and its repository
 * @returns {void}
 */
export const assertJobTools = resolution => {
  const { reason } = projectJobTools(resolution);
  if (reason) {
    throw invalid(jobToolsRefusal(reason));
  }
};

/**
 * An account as the API shows it: without its secret ref, with the expiry a
 * person has to act on, and with what gh or glab its test found it could mint.
 *
 * @param {GitAccountRecord} account - The account
 * @returns {GitAccount & { jobTools: JobTools }} The view
 */
export const accountView = account => ({
  ...publicView(account),
  expiresAt: signInExpiry(account, Date.now()),
  jobTools: jobTools(account),
});

/**
 * Validate the account and tool choice before saving a project mapping.
 * @param {Pick<Services,'git'>} services - Accounts
 * @param {Project} project - Project being mapped
 * @param {{ account?:string|null,tools?:boolean }} mapping - Proposed mapping
 */
export const assertMappingAccount = async (services, project, mapping) => {
  if (!mapping.account && !mapping.tools) {
    return;
  }
  const repo =
    project.sourceKind === 'git' ? parseRemote(project.source) : null;
  let account;
  if (mapping.account) {
    account = await services.git.getAccount(mapping.account, {
      projectId: project.id,
    });
    const { label } = PROJECT_TOKENS['github-projects'];
    if (account.projectId && account.label === label) {
      throw invalid(
        'This token is for GitHub Projects only: the project cannot clone or push with it'
      );
    }
  } else {
    const fallback = await resolveAccount(services, null, repo);
    account = fallback.account;
  }
  if (mapping.tools) {
    assertJobTools({ account, repo });
  }
  if (account && repo) {
    installationRepository(installationBase(account), repo, account.method);
  }
};
