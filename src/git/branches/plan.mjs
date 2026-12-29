/** @import { JobLink, JobState, FailureKind } from '#services/types.d.ts' */
/** @import { JobLinks } from '#services/issues/types.d.ts' */
/** @import { Autopilot } from '#services/review/autopilot.mjs' */

import { DAY_MS } from '#core/constants.mjs';
import { gitTry } from '#executor/git.mjs';
import { HISTORY_STATES } from '#services/constants.mjs';
import { protectedRefMatcher } from '#services/job-branch.mjs';
import { activeSeries } from '#services/review/state.mjs';

import { QUEUE_NAMESPACE } from '../queue/constants.mjs';
import { finishedWork, landingOf } from '../queue/finished-work.mjs';
import { digest } from '../queue/policy.mjs';
import { includesCommit } from '../queue/reviewed-range.mjs';
import { group } from '../queue/summary.mjs';
import { fetchTips, jobName, targetTip } from './archive.mjs';
import { FETCH_HEADS } from './constants.mjs';
import { onTarget } from './on-target.mjs';
import { branchName, jobBranch, targetStep } from './work-target.mjs';

export { onTarget };

/** @import { Project, Services } from '#services/types.d.ts' */
/** @import { GitOptions } from '#executor/types.d.ts' */
/** @import { Landing } from '../queue/finished-work.mjs' */
/** @import { Lane } from '../queue/types.d.ts' */
/** @import { Branch, Job, Snapshot, Settings, Remote, Finished, Proof, Sightings } from './types.d.ts' */
export const batchSize = 20;
/** When cleanup first found the work of a branch on its target. */
export const SIGHTINGS = 'git.landed';

/** @param {Job} job - Unfinished work
 * @returns {unknown[]} Every job, branch and commit it may still need */
const inputs = job => {
  const m = job.metadata;

  return [
    job.id,
    job.parentId,
    job.baseRef,
    job.branch,
    m.fixOf,
    m.fixBranch,
    m.fixCommit,
    m.sourceJobId,
    m.sourceBranch,
    m.mergeHead,
    m.targetBranch,
    m.source,
    m.sourceJob,
    m.mergeBranch,
    m.baseCommit,
    m.rerunOf,
    m.retryOf,
  ];
};

/** @param {Services} services - Primary
 * @param {Project} project - Include queues of its other targets and remotes
 * @param {(key:unknown,reason:string)=>void} hold - Register blockers
 * @returns {Promise<Landing[]>} What the queue landed */
async function queues(services, project, hold) {
  const landings = await finishedWork(services, project);
  const keys = await services.kv.keys(QUEUE_NAMESPACE);
  /** Collect protected work and evidence for this project's queue.
   * @param {Lane} lane - Stored queue */
  const collectEntries = lane => {
    hold(lane.base, 'queue base');
    for (const e of lane.entries) {
      if (e.inFlight || group(e) !== 'Retired') {
        // The queue withdraws a check repair once the branch of any work it
        // replaced is gone. `gate` lists that work.
        hold(
          [
            e.id,
            e.integration,
            e.fix,
            e.branch,
            e.sourceBranch,
            e.head,
            e.gate,
          ],
          `merge queue: ${e.state}`
        );
        continue;
      }
      const landing = landingOf(lane, e);
      if (landing) {
        landings.push(landing);
      }
    }
  };

  for (const key of keys) {
    /** @type {Lane} */
    const lane = await services.kv.get(QUEUE_NAMESPACE, key);
    if (lane?.project !== project.id) {
      continue;
    }
    collectEntries(lane);
  }
  return landings;
}

/** Include parked jobs and every queue of the project.
 * @param {Services} services - Primary
 * @param {Project} project - Current project
 * @param {string} restoreKey - Its repository
 * @returns {Promise<{ jobs: Map<string, { series: string; relations?: JobLink[]; children?: JobLink[]; followUps?: JobLink[]; relatedJobs?: JobLink[]; waitingForSubJobs?: boolean; aggregate?: { total: number; succeeded: number; failed: number; done: number; }; links?: JobLinks; autopilot?: Autopilot; id: string; projectId: string; title: string; prompt: string; kind: 'agent' | 'review'; parentId: string | null; provider: string; model: string | null; effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null; accountId: string | null; mode: 'rw' | 'ro'; baseRef: string | null; branch: string | null; labels: string[]; nodeAffinity: string | null; priority: number; rank: number; state: JobState; attempts: number; maxAttempts: number; createdBy: string; requesterPersonId?: string; createdAt: number; updatedAt: number; startedAt: number | null; finishedAt: number | null; availableAt: number | null; leaseNode: string | null; leaseExpiresAt: number | null; exitCode: number | null; error: string | null; resultSummary: string | null; pid: number | null; memoryPeak?: number; failureKind?: FailureKind; metadata: Record<string, any>; pushError: string | null; pushSkipped: 'project-disabled' | null; position?: number; }>; held: Map<string, string>; landings: Landing[]; seen: Sightings; }>}
 * Checkout owners, queue holds, landing targets, and known sightings.
 */
export async function dependencies(services, project, restoreKey) {
  const history = await services.jobs.branchHistory(project.id);
  const jobs = new Map(history.jobs.map(job => [job.id, job]));
  const restored = await services.kv.get('git.restored', restoreKey);
  for (const job of jobs.values()) {
    job.updatedAt = Math.max(
      job.updatedAt,
      restored?.[job.branch ?? `vespiary/${job.id}`] ?? 0
    );
  }
  const saved = await services.kv.get(SIGHTINGS, restoreKey);
  /** @type {Sightings} */
  const seen = saved ?? {};
  /** @type {Map<string,string>} */
  const held = new Map();
  /** @param {unknown} key - Job, branch or commit
   * @param {string} reason - Blocking use */
  function hold(key, reason) {
    if (key && typeof key === 'object') {
      for (const value of Object.values(key)) {
        hold(value, reason);
      }
    } else if (typeof key === 'string') {
      held.set(branchName(key), reason);
    }
  }
  hold(history.sources, 'unfinished job');
  for (const job of jobs.values()) {
    if (!HISTORY_STATES.some(s => s === job.state)) {
      hold(inputs(job), 'unfinished job');
    }
  }
  const approvals = await services.approvals.pending();
  for (const approval of approvals) {
    hold([approval.jobId, approval.detail], 'pending approval');
  }
  const landings = await queues(services, project, hold);

  return { jobs, held, landings, seen };
}

/** @param {string} name - Remote ref
 * @param {Snapshot['jobs']} jobs - Project history
 * @returns {Job|undefined} The job its name belongs to */
const namedJob = (name, jobs) => jobs.get(jobBranch.exec(name)?.[1] ?? '');

/** @param {Branch} branch - Remote ref
 * @param {Job|undefined} job - Job matching the name
 * @param {Project} project - Pinned repository
 * @returns {'foreign name' | 'no matching job' | 'tip changed' | null}
 * Null when the branch still points to the matching job's commit.
 */
const ownership = (branch, job, project) => {
  if (!jobName.test(branch.name)) {
    return 'foreign name';
  }
  if (
    !job ||
    job.projectId !== project.id ||
    (job.branch ?? job.metadata.mergeBranch) !== branch.name ||
    (job.metadata.mergeSource &&
      job.metadata.mergeSource !== digest(project.source))
  ) {
    return 'no matching job';
  }
  return job.metadata.commit === branch.commit.sha ? null : 'tip changed';
};

/** @param {Job} job - Any round of a review
 * @returns {string} The work that started it */
const rootOf = job => job.autopilot?.root ?? job.id;

/** @param {Job} job - Owner
 * @param {Snapshot} state - Project dependencies
 * @returns {string|undefined} What still needs the branch */
const blocker = (job, { held, jobs }) => {
  const root = rootOf(job);
  for (const id of [root, job.series]) {
    const status = jobs.get(id)?.autopilot?.status;
    if (status && activeSeries.includes(status)) {
      return 'open review';
    }
  }
  for (const key of [job.id, job.metadata.commit, job.series, root]) {
    if (held.has(key)) {
      return held.get(key);
    }
  }
};

/** @param {Branch} branch - Remote ref
 * @param {Job|undefined} job - Job matching the name
 * @param {Snapshot} state - Project dependencies
 * @param {Pick<Settings,'project'|'pulls'|'skip'> & {protectedRef:(ref:string)=>boolean}} settings - Current rules
 * @returns {string|undefined} Why it stays, whatever landed */
const kept = (branch, job, state, { project, pulls, skip, protectedRef }) => {
  const { name } = branch;
  if (branch.protected || protectedRef(`refs/heads/${name}`)) {
    return 'protected';
  }
  if (pulls.has(name)) {
    return 'open pull request';
  }
  return (
    ownership(branch, job, project) ??
    state.held.get(name) ??
    skip ??
    (job && blocker(job, state))
  );
};

/** Jobs can hold the same commit for different targets, so a landing says
 * nothing about the work of another review or on another branch.
 * @param {string} target - Landing branch
 * @param {Job} job - Job or member of its review
 * @param {string} sha - Reviewed commit
 * @returns {string}
 * A cache key scoped to the target and the work's original boundary.
 */
const proofKey = (target, job, sha) =>
  JSON.stringify([target, rootOf(job), sha]);

/** A record counts only while the commit it names is in the history of its
 * target. Earlier rounds of that work end inside the range its review covered.
 * @param {GitOptions} options - Recovery repository
 * @param {Map<string,string|undefined>} tips - Targets
 * @param {Snapshot} state - Queue records
 * @returns {Promise<Map<string,Proof>>} What landed, by `proofKey` */
const recorded = async (options, tips, { landings, jobs }) => {
  /** @type {Map<string,Proof>} */
  const proofs = new Map();
  /** Record proofs only for a candidate still reachable from its target.
   * @param {Landing} landing - Queue record */
  const recordLanding = async ({ base, entry, repaired }) => {
    const { id, candidate, head, reviewedBase } = entry;
    const tip = tips.get(base);
    if (!tip || !candidate) {
      return;
    }
    const there = await includesCommit(options, tip, candidate);
    if (!there) {
      return;
    }
    const at = entry.leftAt ?? entry.finishedAt ?? entry.reviewedAt;
    for (const row of [entry, ...repaired]) {
      const owner = jobs.get(row.id);
      if (owner) {
        proofs.set(proofKey(base, owner, row.head), { reason: 'landed', at });
      }
    }
    const job = jobs.get(id);
    if (job && reviewedBase) {
      const range = [head, `^${reviewedBase}`, '--'];
      const commits = await gitTry(['rev-list', ...range], options);
      for (const sha of commits?.trim().split('\n') ?? []) {
        const key = proofKey(base, job, sha);
        if (!proofs.has(key)) {
          proofs.set(key, { reason: 'superseded', at });
        }
      }
    }
  };

  for (const landing of landings) {
    await recordLanding(landing);
  }

  return proofs;
};

/** Results by archive and target, then by branch commit. They depend on nothing
 * but the two commits, so a backlog that cannot be cleaned up costs little per
 * sweep.
 * @type {Map<string,{tip:string|undefined,reasons:Map<string,string|null|undefined>}>} */
const checked = new Map();

/** @param {GitOptions} options - Recovery repository
 * @param {string} target - Branch
 * @param {string|undefined} tip - Its commit
 * @returns {Map<string,string|null|undefined>} What is known about that commit */
const resultsOf = ({ cwd }, target, tip) => {
  const key = JSON.stringify([cwd, target]);
  let known = checked.get(key);
  if (!known || known.tip !== tip) {
    known = { tip, reasons: new Map() };
    checked.set(key, known);
  }
  return known.reasons;
};

/** The branch a job's work is for.
 * @param {Job} job - Owner of a branch
 * @param {Snapshot['jobs']} jobs - Project history
 * @param {string} base - Default branch
 * @param {string} branch - Branch to prove landed
 * @returns {string|undefined} Its target */
const targetOf = (job, jobs, base, branch) => {
  const seen = new Set();
  const own = new Set([branch]);
  /** @type {Job|undefined} */
  let next = job;
  while (next && !seen.has(next)) {
    seen.add(next);
    const { target, from = '', implicit } = targetStep(next, own);
    if (target) {
      return target;
    }
    if (implicit) {
      return base === branch ? undefined : base;
    }
    next = jobs.get(from);
  }
  return undefined;
};

/** @param {Remote} remote - Recovery repository
 * @param {Finished[]} finished - Branches nothing else needs
 * @param {Snapshot} state - Dependencies
 * @returns {Promise<(row:Finished)=>Promise<Proof|undefined>>} Whether the target has the work of a branch */
const prover = async ({ options, url }, finished, state) => {
  /** @type {Map<string,string|undefined>} */
  const tips = new Map();
  for (const target of [
    ...finished.map(row => row.target),
    ...state.landings.map(row => row.base),
  ]) {
    if (!tips.has(target)) {
      const tip = await targetTip(options, url, target);
      tips.set(target, tip);
      if (tip) {
        // Without a ref, Git downloads the whole history again next time.
        const ref = `refs/vespiary/targets/${digest(target)}`;
        await fetchTips(options, url, [`+${tip}:${ref}`]);
      }
    }
  }
  /**
   * @param {string} target - Branch
   * @returns {Map<string, string | null | undefined>}
   * Verified landing results for the supplied target tip.
   */
  const known = target => resultsOf(options, target, tips.get(target));
  const unknown = finished.filter(
    ({ branch, target }) => !known(target).has(branch.commit.sha)
  );
  const heads = [...new Set(unknown.map(({ branch }) => branch.commit.sha))];
  for (let i = 0; i < heads.length; i += FETCH_HEADS) {
    await fetchTips(options, url, heads.slice(i, i + FETCH_HEADS));
  }
  const proofs = await recorded(options, tips, state);

  return async ({ branch, job, target }) => {
    const { sha } = branch.commit;
    const tip = tips.get(target);
    const reasons = known(target);
    const proof = proofs.get(proofKey(target, job, sha));
    if (proof) {
      return proof;
    }
    if (tip && (!reasons.has(sha) || reasons.get(sha) === null)) {
      const found = await onTarget(options, tip, sha);
      reasons.set(sha, found);
    }
    const reason = reasons.get(sha);

    return reason ? { reason } : undefined;
  };
};

/** Work somebody landed outside the queue has no landing time, and its job can
 * be long over by then. The first look that finds it on the target counts.
 * @param {Finished} row - Branch whose work is on its target
 * @param {Sightings[string]|undefined} known - Earlier look
 * @param {number} now - Current time
 * @returns {Sightings[string]} When it was first seen there */
const sighting = ({ branch, target }, known, now) => {
  const { sha } = branch.commit;

  return known?.sha === sha && known.target === target
    ? known
    : { sha, target, at: now };
};

/** @param {Branch} branch - Advertised branch
 * @param {Snapshot} state - Dependencies
 * @param {Settings & {protectedRef:ReturnType<typeof protectedRefMatcher>}} settings - Cleanup policy
 * @returns {Finished | {name:string,reason:string}} Verified target or why to keep the branch */
function cleanupCandidate(branch, state, settings) {
  const { name } = branch;
  const job = namedJob(name, state.jobs);
  const reason = kept(branch, job, state, settings);
  if (reason || !job) {
    return { name, reason: reason ?? 'no matching job' };
  }
  const target = targetOf(job, state.jobs, settings.base, name);
  return target
    ? { branch, job, target }
    : { name, reason: 'target could not be established' };
}

/** Only work that is on its target loses its branch.
 * @param {Remote} remote - Recovery repository
 * @param {Branch[]} branches - Host inventory
 * @param {Snapshot} state - Dependencies
 * @param {Settings} settings - Current rules
 * @returns {Promise<{ remove: (Branch & { reason: string; })[]; keep: { name: string; reason: string; }[]; seen: { [k: string]: { sha: string; target: string; at: number; }; }; }>}
 * Removable and retained branches with the newly verified sightings.
 */
export async function classify(remote, branches, state, settings) {
  const { policy, now } = settings;
  const protectedRef = protectedRefMatcher(settings.rules);
  /** @type {{name:string,reason:string}[]} */
  const keep = [];
  /** @type {(Branch & {reason:string})[]} */
  const remove = [];
  /** @type {Finished[]} */
  const finished = [];
  const names = new Set(branches.map(branch => branch.name));
  const seen = Object.fromEntries(
    Object.entries(state.seen).filter(([name]) => names.has(name))
  );
  for (const branch of branches) {
    const candidate = cleanupCandidate(branch, state, {
      ...settings,
      protectedRef,
    });
    if ('target' in candidate) {
      finished.push(candidate);
    } else {
      keep.push(candidate);
    }
  }
  if (finished.length) {
    const prove = await prover(remote, finished, state);
    const age = policy.retentionDays * DAY_MS;
    for (const row of finished) {
      const { branch, job } = row;
      const { name } = branch;
      const proof = await prove(row);
      if (!proof) {
        keep.push({ name, reason: 'not on the target' });
        delete seen[name];
        continue;
      }
      if (proof.at === undefined) {
        seen[name] = sighting(row, seen[name], now);
      }
      const since = Math.max(
        proof.at ?? seen[name].at,
        job.finishedAt ?? 0,
        job.updatedAt
      );
      if (!age || now - since < age) {
        const wait = age ? `kept for ${policy.retentionDays} days` : 'kept';
        keep.push({ name, reason: `${proof.reason}, ${wait}` });
      } else {
        remove.push({ ...branch, reason: proof.reason });
      }
    }
  }
  const sorted = remove.toSorted((a, b) => a.name.localeCompare(b.name));
  for (const { name, reason } of sorted.splice(batchSize)) {
    keep.push({ name, reason: `${reason}, next batch` });
  }
  return { remove: sorted, keep, seen };
}
