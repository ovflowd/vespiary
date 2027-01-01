import { conflict, invalid, notFound } from '#core/errors.mjs';
import { SERIALIZABLE } from '#services/constants.mjs';
import {
  currentBranchRules,
  projectJobBranches,
} from '#services/job-branch.mjs';
import { policyFor as reviewPolicyFor } from '#services/review/policy.mjs';

import { MINTED_NAMESPACE, WORKFLOW_PERMISSION } from './constants.mjs';
import { apiCredential, transportFor } from './credentials.mjs';
import {
  matchesAccountHost,
  apiBase,
  installationBase,
  relativeRepository,
} from './hosts.mjs';
import { jobChecksFor, jobStepsFor } from './job-checks.mjs';
import { revokeInstallationToken, revokeProjectToken } from './minting.mjs';
import { laneFor } from './queue/policy.mjs';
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
 * @property {Pick<Services, 'git' | 'secrets' | 'kv' | 'projects' | 'audit' | 'settings' | 'jobs' | 'checkHistory'>}
 * services - Accounts, secrets, minted tokens, jobs and the audit log
 * @property {string} [grantKey] - Satellite attempt key, otherwise the local job id
 * @property {HostDeps} host - fetch, the clock and binaries
 * @property {Pick<Logger, 'warn'>} log - Where revocation failures go
 */

/**
 * The account a project uses: its mapping's, else its host's default.
 *
 * @param {Pick<Services, 'git'>} services - The git service
 * @param {(Pick<GitMapping, 'accountId'> & Partial<Pick<GitMapping, 'projectId'>>) | null} mapping
 * - The project's mapping, stored or about to be; its project's own accounts
 * count for it
 * @param {RepoRef | null} repo - Its repository
 * @returns {Promise<Pick<Resolution, 'account' | 'accountFrom'>>} The
 * account and why
 */
export const resolveAccount = async (services, mapping, repo) => {
  if (mapping?.accountId) {
    const account = await services.git.getAccount(mapping.accountId, {
      projectId: mapping.projectId,
    });

    const matches =
      !repo ||
      relativeRepository(installationBase(account), repo, account.method);
    return { account: matches ? account : null, accountFrom: 'mapping' };
  }

  if (!repo) {
    return { account: null, accountFrom: null };
  }

  const account = await services.git.defaultAccount(repo.host);

  if (
    !account ||
    !relativeRepository(installationBase(account), repo, account.method)
  ) {
    return { account: null, accountFrom: null };
  }
  return { account, accountFrom: 'host-default' };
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
  const { kv } = deps.services;
  const key = deps.grantKey ?? jobId;

  // SERIALIZABLE: of two tokens minted at once, the second reads the list again
  // and keeps the first, or nobody would ever revoke that one.
  await kv.transaction(async () => {
    const stored = await kv.get(MINTED_NAMESPACE, key);
    const list = Array.isArray(stored) ? stored : [];
    await kv.set(MINTED_NAMESPACE, key, [...list, record], { encrypt: true });
  }, SERIALIZABLE);
};

export { matchesAccountHost } from './hosts.mjs';

/**
 * The credential the daemon's git uses for a job: the SSH key, or an HTTPS
 * token (a GitHub App's minted for the one repository and remembered for
 * revocation).
 *
 * @param {GrantDeps} deps - Services and host access
 * @param {{ jobId: string, account: GitAccountRecord, repo: RepoRef, purpose: GrantPurpose }} input
 * - The job, its account and repository
 * @returns {Promise<{ transport: Transport, minted: boolean, workflows?:boolean, checkCurrent?:()=>Promise<void> }>} The
 * credential, and whether a token was minted for it
 */
const grantTransport = async (deps, { jobId, account, repo, purpose }) => {
  if (!matchesAccountHost(account.host, repo, account.method)) {
    throw conflict(
      `Git account ${account.label} is for ${account.host}, not ${repo.host}`
    );
  }
  const result = await transportFor(
    deps,
    account,
    repo,
    purpose === 'push' ? 'push' : false
  );
  if (result.minted && result.transport.kind === 'https') {
    await remember(deps, jobId, {
      kind: 'github',
      apiUrl: /** @type {string} */ (apiBase(account)),
      token: result.transport.password,
    });
  }
  return result;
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

/**
 * Keep a rejected explicit mapping from falling back to anonymous transport.
 * @param {GitGrant} grant - Grant without a credential
 * @param {Resolution} resolution - Account and mapping resolution
 * @returns {GitGrant}
 * A grant carrying the explicit mapping denial for this request.
 */
const unmappedGrant = (grant, resolution) => {
  if (resolution.accountFrom === 'mapping') {
    throw invalid(
      'The project remote is outside the configured git host installation'
    );
  }
  return grant;
};

/** Warn only on reported permissions. Fine-grained tokens may omit scopes.
 * @param {GitAccountRecord} account - Selected project account
 * @param {GitGrant} grant - Preparation diagnostics
 * @param {boolean} [workflows] - Live installation permission
 */
function workflowNote(account, grant, workflows) {
  const scopes = account.lastCheck?.scopes;
  if (account.hostType !== 'github') {
    return;
  }
  const missing =
    account.method === 'github-app'
      ? workflows === false ||
        (workflows === undefined &&
          scopes?.length &&
          !scopes.includes('workflows:write'))
      : scopes &&
        (scopes.includes('repo') || scopes.includes('public_repo')) &&
        !scopes.includes('workflow');
  if (missing) {
    grant.notes.push(
      `The project account lacks workflow access. For .github/workflows changes: ${WORKFLOW_PERMISSION}`
    );
  }
}

/**
 * The destination a push checks before it writes.
 * @param {Services['settings']} settings - Host allow-list
 * @param {Project} project - Current project
 * @param {Resolution} resolution - Its account and repository
 * @returns {Promise<NonNullable<GitGrant['pushProject']>>} The destination
 */
async function pushProject(settings, project, { account, repo }) {
  const { sourceKind, source, defaultBranch } = project;
  const jobBranchPatterns = projectJobBranches(project);
  const destination = {
    sourceKind,
    source,
    defaultBranch,
    ...(jobBranchPatterns.length && { jobBranchPatterns }),
  };
  if (!account || !repo) {
    return destination;
  }
  const security = await settings.get('security');
  const protection = {
    type: account.hostType,
    api: apiBase(account),
    baseUrl: installationBase(account),
    allowList: security.gitHostAllowList,
    method: account.method,
  };
  return { ...destination, protection };
}

/**
 * Whether a review or the merge queue checks finished work before it lands.
 * No job pushes to its target. Without either of them, the branch it leaves is
 * the last thing Vespiary checks, and a person or the Git host merges it.
 *
 * @param {Pick<Services,'settings'|'kv'>} services - Instance settings and queues
 * @param {Project} project - The job's project
 * @param {string | null | undefined} target - Branch the work is for, or
 * null for the default
 * @param {GitGrant} grant - Carries the effective queue requirements to the executor
 */
async function publicationChecks(services, project, target, grant) {
  const review = await reviewPolicyFor(services.settings, project);
  const lane = await laneFor(
    { services },
    project,
    target ?? project.defaultBranch ?? undefined
  ).catch(() => null);
  grant.checkedLater = review.enabled || lane !== null;
  if (lane?.policy.mergeMethod === 'rebase') {
    grant.rebaseQueue = true;
  }
}

/** What a job's grant says about its target and its own checks.
 * @param {GrantDeps['services']} services - Settings, jobs and history
 * @param {{project:Project,baseRef?:string|null,job?:Job}} about - The job
 * @param {GitGrant} grant - Filled for the executor */
async function jobRules(services, { project, baseRef, job }, grant) {
  await publicationChecks(services, project, baseRef, grant);
  grant.jobChecks = await jobChecksFor(services, project, job);
  grant.jobSteps = await jobStepsFor(services, project, job);
}

/**
 * Build the executor's transport, identity and signing grant on the primary.
 * The legacy tools field stays null for satellites running older releases.
 *
 * @param {GrantDeps} deps - Services and host access
 * @param {{ jobId: string, projectId: string, purpose: GrantPurpose, mode: Job['mode'], baseRef?: string | null, job?: Job, record?: boolean }}
 * request - The job, its project, what the grant is for, the job's mode, the
 * branch its work is for, the whole job if it may get a shorter list of checks,
 * and whether the audit log gets a row
 * @returns {Promise<GitGrant>} The grant
 */
export const buildGrant = async (
  deps,
  { jobId, projectId, purpose, mode, baseRef, job, record = true }
) => {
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
  const { settings } = deps.services;
  if (purpose === 'job') {
    await jobRules(deps.services, { project, baseRef, job }, grant);
  } else {
    grant.branchRules = await currentBranchRules(project, settings);
  }
  if (purpose === 'commit') {
    return grant;
  }
  if (purpose === 'push') {
    grant.pushProject = await pushProject(settings, project, resolution);
  }
  if (!account) {
    return unmappedGrant(grant, resolution);
  }

  if (!repo) {
    grant.notes.push(
      `git account ${account.label} is not used: ${project.name} has no remote repository Vespiary clones`
    );

    return grant;
  }

  const request = { jobId, account, repo, purpose };
  const { transport, minted, checkCurrent, workflows } = await grantTransport(
    deps,
    request
  );
  if (purpose === 'job' && mode === 'rw' && project.pushBranches) {
    workflowNote(account, grant, workflows);
  }
  grant.transport = transport;

  if (record) {
    await deps.services.audit.record({
      actor: `job:${jobId}`,
      via: 'executor',
      action: 'git.grant',
      target: account.id,
      data: { projectId, purpose, minted, tools: false },
    });
  }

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
  const key = deps.grantKey ?? jobId;
  const stored = await deps.services.kv.get(MINTED_NAMESPACE, key);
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
        if (apiBase(account) !== record.apiUrl) {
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

  await deps.services.kv.delete(MINTED_NAMESPACE, key);

  return revoked;
};
