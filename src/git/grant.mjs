import { conflict, notFound } from '#core/errors.mjs';
import { currentBranchRules } from '#services/job-branch.mjs';

import { APP_TOOLS_PERMISSIONS, MINTED_NAMESPACE } from './constants.mjs';
import {
  accountSecret,
  httpsToken,
  httpsUsername,
  apiCredential,
} from './credentials.mjs';
import { apiBase } from './hosts.mjs';
import { jobToolsRefusal, projectJobTools } from './job-tools.mjs';
import {
  mintProjectToken,
  revokeInstallationToken,
  revokeProjectToken,
} from './minting.mjs';
import { parseRemote } from './remote.mjs';
import { checkTransportExpiry } from './transport.mjs';

/** @import { Logger } from 'pino' */
/** @import { Job, Project, Services } from '#services/types.d.ts' */
/**
 * @import {
 *   GitAccountRecord,
 *   GitGrant,
 *   GitMapping,
 *   GitProfileRecord,
 *   GrantPurpose,
 *   HostDeps,
 *   MintedToken,
 *   RepoRef,
 *   Resolution,
 *   Transport,
 * } from './types.d.ts'
 */

/**
 * @typedef {object} GrantDeps
 * @property {Pick<Services, 'git' | 'secrets' | 'kv' | 'projects' | 'audit' | 'settings'>}
 * services - Accounts, secrets, minted tokens and the audit log
 * @property {HostDeps} host - fetch, the clock and binaries
 * @property {Pick<Logger, 'warn'>} log - Where revocation failures go
 */

/**
 * The account a project uses: its mapping's, else its host's default.
 *
 * @param {Pick<Services, 'git'>} services - The git service
 * @param {Pick<GitMapping, 'accountId'> | null} mapping - The project's
 * mapping, stored or about to be
 * @param {RepoRef | null} repo - Its repository
 * @returns {Promise<Pick<Resolution, 'account' | 'accountFrom'>>} The
 * account and why
 */
export const resolveAccount = async (services, mapping, repo) => {
  if (mapping?.accountId) {
    const account = await services.git.getAccount(mapping.accountId);

    return { account, accountFrom: 'mapping' };
  }

  if (!repo) {
    return { account: null, accountFrom: null };
  }

  const account = await services.git.defaultAccount(repo.host);

  return { account, accountFrom: account ? 'host-default' : null };
};

/**
 * The profile a project uses: its mapping's, else its host's default, else
 * the global default.
 *
 * @param {Pick<Services, 'git'>} services - The git service
 * @param {GitMapping | null} mapping - The project's mapping
 * @param {RepoRef | null} repo - Its repository
 * @returns {Promise<Pick<Resolution, 'profile' | 'profileFrom'>>} The
 * profile and why
 */
const resolveProfile = async (services, mapping, repo) => {
  if (mapping?.profileId) {
    const profile = await services.git.getProfile(mapping.profileId);

    return { profile, profileFrom: 'mapping' };
  }

  const found = await services.git.defaultProfile(repo?.host ?? null);

  return { profile: found?.profile ?? null, profileFrom: found?.from ?? null };
};

/**
 * Which account and profile a project uses: its mapping, else the defaults of
 * its repository's host, else the global default profile.
 *
 * @param {Pick<Services, 'git'>} services - The git service
 * @param {Project} project - The project
 * @returns {Promise<Resolution>} The account, the profile and why
 */
export const resolveProject = async (services, project) => {
  const repo =
    project.sourceKind === 'git' ? parseRemote(project.source) : null;
  const mapping = await services.git.getMapping(project.id);
  const account = await resolveAccount(services, mapping, repo);
  const profile = await resolveProfile(services, mapping, repo);

  return { repo, ...account, ...profile, tools: mapping?.tools ?? false };
};

/**
 * Remembers a token minted for a job, sealed, so the job's end revokes it.
 *
 * @param {GrantDeps} deps - The kv service
 * @param {string} jobId - The job
 * @param {MintedToken} record - The token
 * @returns {Promise<void>}
 */
const remember = async (deps, jobId, record) => {
  const stored = await deps.services.kv.get(MINTED_NAMESPACE, jobId);
  const list = Array.isArray(stored) ? stored : [];
  await deps.services.kv.set(MINTED_NAMESPACE, jobId, [...list, record], {
    encrypt: true,
  });
};

/**
 * gh's environment for a token. gh reads `GH_TOKEN` only for github.com and
 * GHE.com tenants; GitHub Enterprise Server takes `GH_ENTERPRISE_TOKEN`.
 *
 * @param {string} host - The GitHub host
 * @param {string} token - The token
 * @returns {Record<string, string>} The environment
 */
export const ghEnv = (host, token) => {
  if (host === 'github.com') {
    return { GH_TOKEN: token };
  }

  if (host.endsWith('.ghe.com')) {
    return { GH_TOKEN: token, GH_HOST: host };
  }

  return { GH_ENTERPRISE_TOKEN: token, GH_HOST: host };
};

/**
 * Mints the token gh or glab get in a job: a GitHub App installation token
 * that opens pull requests but cannot push, or a GitLab project access token.
 *
 * @param {GrantDeps} deps - Services and host access
 * @param {{ jobId: string, account: GitAccountRecord, repo: RepoRef }} input
 * - The job, its account (a GitHub App, or a GitLab token or OAuth account)
 * and repository
 * @returns {Promise<Record<string, string>>} The environment
 */
const mintToolsEnv = async (deps, { jobId, account, repo }) => {
  if (account.method === 'github-app') {
    const minted = await httpsToken(deps, account, {
      repo: repo.path,
      permissions: APP_TOOLS_PERMISSIONS,
    });
    await remember(deps, jobId, {
      kind: 'github',
      apiUrl: /** @type {string} */ (apiBase(account)),
      token: minted.token,
    });

    return ghEnv(repo.host, minted.token);
  }

  const apiUrl = /** @type {string} */ (apiBase(account));
  const { token, apiHost } = await apiCredential(deps, account);
  const minted = await mintProjectToken(apiHost, {
    apiUrl,
    token,
    path: repo.path,
    name: `vespiary job ${jobId}`,
  });
  await remember(deps, jobId, {
    kind: 'gitlab',
    apiUrl,
    accountId: account.id,
    project: repo.path,
    tokenId: minted.id,
  });

  return { GITLAB_TOKEN: minted.token, GITLAB_HOST: repo.host };
};

/**
 * The environment gh or glab get in a job: only a token minted for the job,
 * by the same rule the project's settings were checked with, which the
 * account may no longer meet. gh and glab are optional, so an account that
 * cannot mint the token, or a host that refuses to (a GitLab account below
 * Maintainer, gitlab.com Free), leaves the job without them and says why,
 * instead of failing it.
 *
 * @param {GrantDeps} deps - Services and host access
 * @param {{ jobId: string, account: GitAccountRecord, repo: RepoRef }} input
 * - The job, its account and repository
 * @returns {Promise<{ env: Record<string, string> | null, note: string | null }>}
 * The environment, or why there is none
 */
const toolsEnv = async (deps, input) => {
  const allowed = projectJobTools(input);
  if (allowed.reason) {
    return { env: null, note: jobToolsRefusal(allowed.reason) };
  }

  let env;
  try {
    env = await mintToolsEnv(deps, input);
  } catch (error) {
    deps.log.warn(
      { err: error, jobId: input.jobId },
      'could not mint a token for gh/glab'
    );
    const reason = error instanceof Error ? error.message : String(error);

    return {
      env: null,
      note: `gh/glab are not signed in for this job: ${reason}`,
    };
  }

  return { env, note: null };
};

/**
 * The credential the daemon's git uses for a job: the SSH key, or an HTTPS
 * token (a GitHub App's minted for the one repository and remembered for
 * revocation).
 *
 * @param {GrantDeps} deps - Services and host access
 * @param {{ jobId: string, account: GitAccountRecord, repo: RepoRef }} input
 * - The job, its account and repository
 * @returns {Promise<{ transport: Transport, minted: boolean, checkCurrent?:()=>Promise<void> }>} The
 * credential, and whether a token was minted for it
 */
const grantTransport = async (deps, { jobId, account, repo }) => {
  if (account.method === 'ssh') {
    const privateKey = await accountSecret(deps.services, account);

    return {
      transport: { kind: 'ssh', host: repo.host, privateKey },
      minted: false,
    };
  }

  const token = await httpsToken(deps, account, { repo: repo.path });
  if (token.minted) {
    await remember(deps, jobId, {
      kind: 'github',
      apiUrl: /** @type {string} */ (apiBase(account)),
      token: token.token,
    });
  }

  return {
    transport: {
      kind: 'https',
      host: repo.host,
      username: httpsUsername(account),
      password: token.token,
      expiresAt: token.expiresAt,
      ...(token.refreshDetail ? { refreshDetail: token.refreshDetail } : {}),
    },
    minted: token.minted,
    checkCurrent: token.checkCurrent,
  };
};

/**
 * The identity and signing descriptor of a profile.
 *
 * @param {GitProfileRecord | null} profile - The profile, if any
 * @returns {Pick<GitGrant, 'identity' | 'signing'>} What the grant carries
 */
const profileGrant = profile => {
  if (!profile) {
    return { identity: null, signing: null };
  }

  return {
    identity: { name: profile.userName, email: profile.userEmail },
    signing:
      profile.signing === 'none'
        ? null
        : {
            kind: profile.signing,
            publicKey: profile.publicKey,
            keyId: profile.keyId,
            socket: profile.signerSocket,
          },
  };
};

/** @param {GitAccountRecord} account - Push host */
const protectionApi = account => ({
  type: account.hostType,
  api: apiBase(account),
});

/**
 * What a job clones, commits and pushes with: identity, signing descriptor,
 * transport credential, and a short-lived gh/glab token when the project
 * allows it. Built from the store, so a satellite gets the primary's.
 *
 * @param {GrantDeps} deps - Services and host access
 * @param {{ jobId: string, projectId: string, purpose: GrantPurpose, mode: Job['mode'] }}
 * request - The job, its project, what the grant is for and the job's mode
 * (only read-write jobs get gh/glab: their token can write to the host)
 * @returns {Promise<GitGrant>} The grant
 */
export const buildGrant = async (deps, { jobId, projectId, purpose, mode }) => {
  const project = await deps.services.projects.find(projectId);
  if (!project) {
    throw notFound(`project ${projectId} not found`);
  }

  const resolution = await resolveProject(deps.services, project);
  const { account, profile, repo } = resolution;
  /** @type {GitGrant} */
  const grant = {
    ...profileGrant(profile),
    transport: null,
    tools: null,
    notes: [],
  };
  if (purpose === 'push') {
    const { sourceKind, source, defaultBranch } = project;
    grant.pushProject = { sourceKind, source, defaultBranch };
    if (account && repo) {
      grant.pushProject.protection = protectionApi(account);
    }
    const { settings } = deps.services;
    grant.branchRules = await currentBranchRules(project, settings);
  }
  if (!account) {
    return grant;
  }

  if (!repo) {
    grant.notes.push(
      `git account ${account.label} is not used: ${project.name} has no remote repository Vespiary clones`
    );

    return grant;
  }

  const { transport, minted, checkCurrent } = await grantTransport(deps, {
    jobId,
    account,
    repo,
  });
  grant.transport = transport;

  if (resolution.tools && purpose === 'job') {
    if (mode === 'rw') {
      const tools = await toolsEnv(deps, { jobId, account, repo });
      grant.tools = tools.env;
      if (tools.note) {
        grant.notes.push(tools.note);
      }
    } else {
      grant.notes.push('gh/glab are signed in only for read-write jobs');
    }
  }

  await deps.services.audit.record({
    actor: `job:${jobId}`,
    via: 'executor',
    action: 'git.grant',
    target: account.id,
    data: { projectId, purpose, minted, tools: grant.tools !== null },
  });

  await checkCurrent?.();
  checkTransportExpiry(transport, deps.host.now());
  return grant;
};

/**
 * Revokes every token minted for a job. A failure is logged: the tokens
 * expire on their own (an hour on GitHub, within two days on GitLab).
 *
 * @param {GrantDeps} deps - Services and host access
 * @param {string} jobId - The job
 * @returns {Promise<number>} How many tokens were revoked
 */
export const releaseGrants = async (deps, jobId) => {
  const stored = await deps.services.kv.get(MINTED_NAMESPACE, jobId);
  const list = /** @type {MintedToken[]} */ (
    Array.isArray(stored) ? stored : []
  );
  let revoked = 0;
  for (const record of list) {
    try {
      if (record.kind === 'github') {
        await revokeInstallationToken(deps.host, record.apiUrl, record.token);
      } else {
        const account = await deps.services.git.getAccount(record.accountId);
        if (account.method === 'cli' && apiBase(account) !== record.apiUrl) {
          throw conflict('the GitLab API endpoint changed since minting');
        }
        const { token, apiHost } = await apiCredential(deps, account);
        await revokeProjectToken(apiHost, {
          apiUrl: record.apiUrl,
          token,
          path: record.project,
          id: record.tokenId,
        });
      }

      revoked++;
    } catch (error) {
      deps.log.warn(
        { err: error, jobId },
        'could not revoke a git token minted for a job'
      );
    }
  }

  await deps.services.kv.delete(MINTED_NAMESPACE, jobId);

  return revoked;
};
