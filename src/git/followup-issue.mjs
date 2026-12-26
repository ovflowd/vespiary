/** @import { Finding as FindingType } from '../review/contract.mjs' */

import { conflict } from '#core/errors.mjs';
import { createKeyedLocks } from '#core/schedule.mjs';
import { scrubText } from '#core/scrub.mjs';
import { truncate } from '#core/text.mjs';
import { followupText } from '#services/review/followups.mjs';

import { httpsToken } from './credentials.mjs';
import { resolveProject } from './grant.mjs';
import { hostDeps } from './host-deps.mjs';
import {
  installationBase,
  installationRepository,
  requireApi,
} from './hosts.mjs';
import { expectOk, hostRequest } from './http.mjs';
import { revokeInstallationToken } from './minting.mjs';
import { digest } from './queue/policy.mjs';
import { repoWebUrl } from './remote.mjs';

/** @import { FetchLike, GitAccount, RepoRef } from './types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Followup} from '#services/review/followups.mjs' */

const locks = createKeyedLocks();

/** @param {ModuleContext} ctx - Daemon
 * @param {Followup} item - Persisted finding
 * @param {Parameters<ModuleContext['services']['followups']['get']>[0]} scope - Visibility
 * @param {boolean} confirmedMissing - Owner verified no issue exists
 * @returns {Promise<string>} The host URL for the matched or newly opened issue.
 */
async function publishIssue(ctx, item, scope, confirmedMissing) {
  const { services } = ctx;
  const project = await services.projects.get(item.projectId, { idOnly: true });
  if (item.sourceDigest !== digest(project.source)) {
    throw conflict('Project source changed since this finding was recorded');
  }
  const { repo, account } = await resolveProject(services, project);
  if (!repo || !account || !publicIssueTarget(item, repo, account)) {
    throw conflict(
      'Issue export requires a connected GitHub or GitLab account and a project follow-up without personal context'
    );
  }
  const host = hostDeps(ctx);
  const base = requireApi(account);
  const repository = installationRepository(installationBase(account), repo);
  const { token, apiHost, minted } = await httpsToken(
    { services, host },
    account,
    {
      repo: repository,
      permissions: { issues: 'write' },
    }
  );
  const github = account.hostType === 'github';
  const path = github
    ? `repos/${repository.split('/').map(encodeURIComponent).join('/')}`
    : `projects/${encodeURIComponent(repository)}`;
  try {
    const create = await services.followups.beginExport(scope, item.id);
    const dest = {
      github,
      url: `${base}/${path}/issues`,
      fetch: apiHost.fetch,
      token,
      marker: `<!-- vespiary-followup:${item.id} -->`,
    };
    let issue;
    if (!create) {
      issue = await findIssue(dest, confirmedMissing);
    }
    if (!issue) {
      issue = await sendIssue(item, dest, services.followups);
    }
    const id = github ? issue?.number : issue?.iid;
    if (!Number.isSafeInteger(id) || id < 1) {
      throw conflict('Host did not return an issue number');
    }
    return `${repoWebUrl(repo)}/${github ? '' : '-/'}issues/${id}`;
  } finally {
    if (minted) {
      await revokeInstallationToken(apiHost, base, token).catch(() => {
        ctx.log.warn(
          { projectId: project.id },
          'Could not revoke follow-up issue token'
        );
      });
    }
  }
}

/** @typedef {{github:boolean,url:string,fetch:FetchLike,token:string,marker:string}} Destination */

/** A timed-out POST can still succeed. Reconcile before any explicit retry.
 * @param {Destination} dest - Verified destination
 * @param {boolean} confirmedMissing - Owner verified no issue exists
 * @returns {Promise<any>}
 * The matching issue, or undefined when absence has been confirmed.
 */
async function findIssue(
  { github, url, fetch, token, marker },
  confirmedMissing
) {
  for (let page = 1; page <= 100; page++) {
    const response = await hostRequest(
      fetch,
      `${url}?state=all&per_page=100&page=${page}`,
      { token, verifyEndpoint: true }
    );
    expectOk(response, 'Find follow-up issue');
    const issues = response.body;
    if (!Array.isArray(issues)) {
      throw conflict('Invalid issue list from host');
    }
    const match = issues.find(
      issue =>
        !issue?.pull_request &&
        String(github ? issue?.body : issue?.description).includes(marker)
    );
    if (match) {
      return match;
    }
    if (issues.length < 100) {
      break;
    }
  }
  if (!confirmedMissing) {
    throw conflict(
      'Issue export pending confirmation. Retry to check the host again. After verifying no issue exists, retry with --issue --confirmed-missing.'
    );
  }
}

// Inspect transport codes before hostRequest redacts authenticated failures.
/**
 * @param {unknown} error - Fetch failure
 * @returns {boolean}
 * True for failures that occurred before the request could reach the host.
 */
function beforeDelivery(error) {
  if (!(error instanceof Error)) {
    return false;
  }
  const cause = error.cause instanceof Error ? error.cause : error;
  return (
    'code' in cause &&
    [
      'EAI_AGAIN',
      'ENOTFOUND',
      'ECONNREFUSED',
      'ENETUNREACH',
      'EHOSTUNREACH',
      'UND_ERR_CONNECT_TIMEOUT',
    ].includes(String(cause.code))
  );
}

/** @param {Followup} item - Finding
 * @param {Destination} dest - Verified destination
 * @param {ModuleContext['services']['followups']} followups - Export intents
 * @returns {Promise<any>} The accepted host response body.
 */
async function sendIssue(
  item,
  { github, url, fetch, token, marker },
  followups
) {
  const title = truncate(
    scrubText(
      `${item.finding.class} in ${item.finding.location.file}`,
      Infinity
    ),
    160
  );
  const description = `${scrubText(followupText(item), Infinity)}\n\n${marker}`;
  const response = await hostRequest(
    async (endpoint, init) => {
      try {
        return await fetch(endpoint, init);
      } catch (error) {
        if (beforeDelivery(error)) {
          await followups.rejectExport(item.id);
        }
        throw error;
      }
    },
    url,
    {
      method: 'POST',
      token,
      verifyEndpoint: true,
      body: github ? { title, body: description } : { title, description },
    }
  );
  if (
    response.status >= 400 &&
    response.status < 500 &&
    response.status !== 408
  ) {
    await followups.rejectExport(item.id);
  }
  expectOk(response, 'Create follow-up issue');
  return response.body;
}

/** @param {ModuleContext} ctx - Daemon
 * @param {Parameters<ModuleContext['services']['followups']['get']>[0]} scope - Authorized visibility
 * @param {string} id - Follow-up
 * @param {string|{actor:string,confirmedMissing?:boolean}} owner - Authorized actor and optional recovery decision
 * @returns {Promise<{ id: string; fingerprint: string; projectId: string; project: string; workId: string; reviewId: string; finding: FindingType; rule: string; createdAt: number; seenAt: number; reports: number; tries: number; question: string | null; evidence: string | null; needsPerson: string | null; dismissedAt: number | null; fileUrl: string | null; workTitle: any; dismissedBy: any; dismissalReason: any; jobId: any; sourceDigest: string; issueUrl: string | null; privateContext: boolean; }>}
 * The follow-up with its recorded issue URL.
 */
export const exportIssue = (ctx, scope, id, owner) =>
  locks.run(id, async () => {
    const { actor, confirmedMissing = false } =
      typeof owner === 'string' ? { actor: owner } : owner;
    const item = await ctx.services.followups.get(scope, id);
    if (item.issueUrl) {
      return item;
    }
    const url = await publishIssue(ctx, item, scope, confirmedMissing);
    return ctx.services.followups.update(scope, id, actor, { issueUrl: url });
  });

/** @param {Followup} item - Finding
 * @param {RepoRef} repo - Source
 * @param {GitAccount} account - Connected account
 * @returns {boolean}
 * True only when the account and public context permit external issue delivery.
 */
export function publicIssueTarget(item, repo, account) {
  return (
    repo.host === account.host &&
    !item.privateContext &&
    ['github', 'gitlab'].includes(account.hostType)
  );
}
