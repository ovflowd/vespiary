import { conflict } from '#core/errors.mjs';
import { createKeyedLocks } from '#core/schedule.mjs';
import { scrubText } from '#core/scrub.mjs';
import { followupText } from '#services/review/followups.mjs';

import { httpsToken } from './credentials.mjs';
import { resolveProject } from './grant.mjs';
import { hostDeps } from './host-deps.mjs';
import { requireApi } from './hosts.mjs';
import { expectOk, hostRequest } from './http.mjs';
import { revokeInstallationToken } from './minting.mjs';
import { digest } from './queue-policy.mjs';
import { repoWebUrl } from './remote.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Followup} from '#services/review/followups.mjs' */

const locks = createKeyedLocks();

/** @param {ModuleContext} ctx - Daemon
 * @param {Followup} item - Persisted finding */
async function publishIssue(ctx, item) {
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
  const { token, apiHost, minted } = await httpsToken(
    { services, host },
    account,
    {
      repo: repo.path,
      permissions: { issues: 'write' },
    }
  );
  const github = account.hostType === 'github';
  const path = github
    ? `repos/${repo.path.split('/').map(encodeURIComponent).join('/')}`
    : `projects/${encodeURIComponent(repo.path)}`;
  try {
    return await sendIssue(item, { github, path, apiHost, base, token, repo });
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

/** @param {Followup} item - Finding
 * @param {{github:boolean,path:string,apiHost:import('./types.d.ts').HostDeps,base:string,token:string,repo:import('./types.d.ts').RepoRef}} dest - Verified destination */
async function sendIssue(item, { github, path, apiHost, base, token, repo }) {
  const title = scrubText(
    `${item.finding.class} in ${item.finding.location.file}`,
    160
  );
  const description = scrubText(followupText(item), Infinity);
  const response = await hostRequest(apiHost.fetch, `${base}/${path}/issues`, {
    method: 'POST',
    token,
    verifyEndpoint: true,
    body: github ? { title, body: description } : { title, description },
  });
  expectOk(response, 'Create follow-up issue');
  const id = github ? response.body?.number : response.body?.iid;
  if (!Number.isSafeInteger(id) || id < 1) {
    throw conflict('Host did not return an issue number');
  }
  return `${repoWebUrl(repo)}/${github ? '' : '-/'}issues/${id}`;
}

/** @param {ModuleContext} ctx - Daemon
 * @param {Parameters<ModuleContext['services']['followups']['get']>[0]} scope - Authorized visibility
 * @param {string} id - Follow-up
 * @param {string} actor - Authorized owner */
export const exportIssue = (ctx, scope, id, actor) =>
  locks.run(id, async () => {
    const item = await ctx.services.followups.get(scope, id);
    if (item.issueUrl) {
      return item;
    }
    const url = await publishIssue(ctx, item);
    return ctx.services.followups.update(scope, id, actor, { issueUrl: url });
  });

/** @param {Followup} item - Finding
 * @param {import('./types.d.ts').RepoRef} repo - Source
 * @param {import('./types.d.ts').GitAccount} account - Connected account */
export function publicIssueTarget(item, repo, account) {
  return (
    repo.host === account.host &&
    !item.privateContext &&
    ['github', 'gitlab'].includes(account.hostType)
  );
}
