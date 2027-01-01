import { MINUTE_MS } from '#core/constants.mjs';
import { conflict } from '#core/errors.mjs';

import { replaced } from '../ci/replaced.mjs';
import { GITHUB_API } from '../constants.mjs';
import { hostRequest } from '../http.mjs';
import { effectivePolicy } from '../policy.mjs';
import { parseRemote } from '../remote.mjs';
import { branchJob } from './work-target.mjs';

/** @import { GitGrant } from '../types.d.ts' */
/** @import { Services, Project } from '#services/types.d.ts' */
/** @typedef {Pick<Project,'id'|'source'>} Repository */
/** @typedef {(suffix:string)=>Promise<any>} Reader */
/** @typedef {(branch:string,sha:string|null,publication?:number|{previous:string},verify?:boolean)=>Promise<void|boolean>} Observer */

/**
 * Pin the newest activity, including deletions, to the actual receive-pack
 * window. Never adopt a creation first seen by a later sweep.
 * @param {Reader} get - GitHub API
 * @param {string} branch - Job branch
 * @param {string} sha - Pushed commit
 * @param {number} [since] - Local start of the creating push
 * @returns {Promise<number | false | null>} False when the activity refers to a different push.
 */
const creationId = async (get, branch, sha, since) => {
  const ref = `refs/heads/${branch}`;
  const events = await get(
    `/activity?ref=${encodeURIComponent(ref)}&direction=desc&per_page=2`
  ).catch(() => null);
  if (!Array.isArray(events) || !events.length) {
    return null;
  }
  const [event, previous] = events;
  if (event?.ref !== ref) {
    return null;
  }
  if (event.after !== sha || event.before !== '0'.repeat(40)) {
    return false;
  }
  const time = Date.parse(event.pushed_at);
  if (
    since !== undefined &&
    (!(time >= Math.floor(since / 1000) * 1000 && time <= Date.now()) ||
      previous)
  ) {
    return null;
  }
  if (!Number.isSafeInteger(event.id) || event.id <= 0) {
    return null;
  }
  return event.id;
};

/**
 * Missing, moved or stale observations cannot be healed by a later poll.
 * @param {Services} services - Primary
 * @param {Repository} project - Repository
 * @param {string} branch - Short name
 * @param {{sha:string|null,maxMinutes:number,get?:Reader,askedAt?:number}} observation - Live tip or absence, maximum gap, optional activity check and when the host was asked, unless Vespiary just pushed
 * @returns {Promise<any>}
 * The updated observation with its verification flag, or undefined without a saved record.
 */
export const observe = async (
  { kv, reviews },
  project,
  branch,
  { sha, maxMinutes, get, askedAt }
) => {
  const key = JSON.stringify([project.id, project.source, branch]);
  const asked = askedAt === undefined ? undefined : { key, at: askedAt };
  await reviews.observe(project.id, branch, sha, asked);
  let event = null;
  if (get && sha) {
    event = await creationId(get, branch, sha);
  }
  for (;;) {
    const saved = await kv.get('git-created', key);
    if (!saved) {
      return;
    }
    const observedAt = Date.now();
    const age = observedAt - saved.observedAt;
    const invalidated = Boolean(
      saved.invalidated ||
      !sha ||
      sha !== saved.commit ||
      !Number.isSafeInteger(saved.observedAt) ||
      age < 0 ||
      age > maxMinutes * MINUTE_MS ||
      (event !== null && saved.creationId !== event)
    );
    const next = { ...saved, observedAt, observedSha: sha, invalidated };
    const updated = await kv.compareAndSet('git-created', key, saved, next);
    if (updated) {
      return {
        ...next,
        verified: !invalidated && typeof event === 'number',
      };
    }
  }
};

/** @param {Services['kv']} kv - Shared store
 * @param {Repository} remote - Granted source
 * @param {Reader} get - GitHub API
 * @param {{branch:string,sha:string,since:number,jobId:string,pushedAt:number}} creation - Published tip */
async function saveCreation(kv, remote, get, creation) {
  const { branch, sha, since, jobId, pushedAt } = creation;
  const key = JSON.stringify([remote.id, remote.source, branch]);
  const pending = {
    source: remote.source,
    branch,
    commit: sha,
    jobId,
    pushedAt,
    observedAt: Date.now(),
    observedSha: sha,
    creationId: null,
  };
  await kv.set('git-created', key, pending);
  const id = await creationId(get, branch, sha, since);
  if (id) {
    await kv.compareAndSet('git-created', key, pending, {
      ...pending,
      creationId: id,
    });
  }
}

/**
 * Track both executor publication and an owner's deferred push.
 * @param {Services} services - Primary
 * @param {{projectId:string,jobId:string,now:() => number}} job - Its project,
 * the publishing job and the clock the servers share, for `pushedAt`: only a
 * push writes that, while `observedAt` moves with every look
 * @param {GitGrant} grant - Daemon transport
 * @returns {Observer|undefined} Branch observer
 */
export const watchPush = (
  services,
  { projectId, jobId, now },
  { pushProject, transport }
) => {
  if (pushProject?.sourceKind !== 'git') {
    return;
  }
  const { source } = pushProject;
  const repo = parseRemote(source);

  const github =
    repo?.host === 'github.com' &&
    transport?.kind === 'https' &&
    transport.host === repo.host &&
    pushProject.protection?.api === GITHUB_API;

  /**
   * @param {string} suffix - Repository endpoint
   * @returns {Promise<any>}
   * The host payload, or null on a non-success response.
   */
  const get = async suffix => {
    if (!github) {
      return null;
    }
    const response = await hostRequest(
      fetch,
      `${GITHUB_API}/repos/${repo.path}${suffix}`,
      { token: transport.password, verifyEndpoint: true }
    );

    return response.status === 200 ? response.body : null;
  };

  const remote = { id: projectId, source };
  return async (branch, sha, since, verify) => {
    if (typeof since === 'object' && sha && since.previous !== sha) {
      const owner = branchJob(branch);
      if (owner) {
        const lineage = await services.jobs
          .publicationLineage(projectId, [jobId])
          .catch(() => undefined);
        if (lineage?.includes(owner)) {
          await replaced(services.kv, remote, branch, since.previous);
        }
      }
    }
    if (typeof since !== 'number' || !sha) {
      const project = await services.projects.get(projectId);
      const defaults = await services.settings.get('gitPolicy');
      const policy = effectivePolicy(defaults, project.providerOverrides);
      const saved = await observe(services, remote, branch, {
        sha,
        maxMinutes: policy.ownershipMaxAgeMinutes,
        get: verify && github ? get : undefined,
      });
      return saved?.verified === true;
    }
    const pushedAt = now();
    const creation = { branch, sha, since, jobId, pushedAt };
    await saveCreation(services.kv, remote, get, creation);
  };
};

export const NOT_OWNER =
  'push refused: job does not own this branch at its current tip';

/**
 * Bind a custom branch to the actual job, independent of review series and
 * cleanup eligibility. Only the daemon writes these receipts. Forget one on
 * observing deletion or movement, even if a later push fails.
 * @param {Services['kv']} kv - Executing daemon's store
 * @param {string} projectId - Project
 * @param {string} jobId - Publishing job
 * @returns {(identity:string,branch:string,old:string)=>Promise<(commit:string)=>Promise<void>>} Check ownership and return a recorder for a successful push
 */
export const jobBranchOwner =
  (kv, projectId, jobId) => async (identity, branch, old) => {
    const key = JSON.stringify([projectId, identity, branch]);
    const namespace = 'job-branch-owner';
    let saved = await kv.get(namespace, key);
    if (saved && (!old || saved.commit !== old)) {
      await kv.compareAndSet(namespace, key, saved, undefined);
      saved = undefined;
    }
    if (old && saved?.jobId !== jobId) {
      throw conflict(NOT_OWNER);
    }
    return async commit => {
      const written = await kv.compareAndSet(namespace, key, saved, {
        jobId,
        commit,
      });
      if (!written) {
        throw conflict(
          'branch pushed but ownership changed during publication'
        );
      }
    };
  };
