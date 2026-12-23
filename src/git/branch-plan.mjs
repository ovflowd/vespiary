import { DAY_MS } from '#core/constants.mjs';
import { git, gitTry } from '#executor/git.mjs';
import { HISTORY_STATES } from '#services/constants.mjs';
import { protectedRefMatcher } from '#services/job-branch.mjs';
import { activeSeries } from '#services/review/state.mjs';

import { fetchTips, jobName, targetTip } from './branch-archive.mjs';
import { digest } from './queue-policy.mjs';
import { group } from './queue-summary.mjs';
import { includesCommit } from './reviewed-range.mjs';

/** @import {Project, Services} from '#services/types.d.ts' */
/** @import {GitOptions} from '#executor/types.d.ts' */
/** @import {Lane,Entry} from './merge.mjs' */
/** @typedef {{name:string,protected:boolean,commit:{sha:string}}} Branch */
/** @typedef {import('#config/types.d.ts').Settings['gitPolicy']} Policy */
export const batchSize = 20;
const revision = /^[a-f\d]{40,64}$/i;
/** Also the branch of a later round. */
const jobBranch = /^vespiary\/(j_[a-z\d]{22})/;
/** When cleanup first found the work of a branch on its target. */
export const SIGHTINGS = 'git.landed';

/** @typedef {Awaited<ReturnType<Services['jobs']['branchHistory']>>['jobs'][number]} Job */
/** @typedef {Awaited<ReturnType<typeof dependencies>>} Snapshot */
/** @typedef {{project:Project,policy:Policy,rules:string[],pulls:Set<string>,base:string,now:number,skip:string|null}} Settings */
/** @typedef {{options:GitOptions,url:string}} Remote */
/** @typedef {{base:string,entry:Entry,repaired:Entry[]}} Landing - A target, the entry that landed there, and those it repaired */
/** @typedef {{branch:Branch,job:Job,target:string}} Finished - A branch nothing else needs, and the branch its work is for */
/** @typedef {{reason:string,at?:number}} Proof - Why the target has the work, and when it got there if the queue landed it */
/** @typedef {Record<string,{sha:string,target:string,at:number}>} Sightings - By branch */

/** @param {string} ref - Branch, however it is written
 * @returns {string} Its name */
const branchName = ref =>
  ref.replace(/^(?:refs\/(?:heads\/|remotes\/origin\/)|origin\/)/, '');

/** @param {Job} job - Unfinished work
 * @returns {unknown[]} Every job, branch and commit it may still need */
function inputs(job) {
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
}

/** @param {Services} services - Primary
 * @param {string} projectId - Include lanes from earlier policies
 * @param {(key:unknown,reason:string)=>void} hold - Register blockers
 * @returns {Promise<Landing[]>} What the queue landed */
async function queues(services, projectId, hold) {
  /** @type {Landing[]} */
  const landings = [];
  const keys = await services.kv.keys('merge.queue');
  for (const key of keys) {
    /** @type {Lane} */
    const lane = await services.kv.get('merge.queue', key);
    if (lane?.project !== projectId) {
      continue;
    }
    const { base } = lane;
    hold(base, 'queue base');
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
      } else if (['landed', 'landed-equivalent'].includes(e.state)) {
        const repaired = lane.entries.filter(row =>
          e.gate?.chain?.includes(row.id)
        );
        landings.push({ base, entry: e, repaired });
      }
    }
  }
  return landings;
}

/** Include parked jobs and queues pinned under earlier policy settings.
 * @param {Services} services - Primary
 * @param {Project} project - Current project
 * @param {string} restoreKey - Its repository */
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
  const landings = await queues(services, project.id, hold);
  return { jobs, held, landings, seen };
}

/** @param {string} name - Remote ref
 * @param {Snapshot['jobs']} jobs - Project history
 * @returns {Job|undefined} The job its name belongs to */
const namedJob = (name, jobs) => jobs.get(jobBranch.exec(name)?.[1] ?? '');

/** @param {Branch} branch - Remote ref
 * @param {Job|undefined} job - Job matching the name
 * @param {Project} project - Pinned repository */
function ownership(branch, job, project) {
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
}

/** @param {Job} job - Any round of a review
 * @returns {string} The work that started it */
const rootOf = job => job.autopilot?.root ?? job.id;

/** @param {Job} job - Owner
 * @param {Snapshot} state - Project dependencies
 * @returns {string|undefined} What still needs the branch */
function blocker(job, { held, jobs }) {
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
}

/** @param {Branch} branch - Remote ref
 * @param {Job|undefined} job - Job matching the name
 * @param {Snapshot} state - Project dependencies
 * @param {Pick<Settings,'project'|'pulls'|'skip'> & {protectedRef:(ref:string)=>boolean}} settings - Current rules
 * @returns {string|undefined} Why it stays, whatever landed */
function kept(branch, job, state, { project, pulls, skip, protectedRef }) {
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
}

/** Jobs can hold the same commit for different targets, so a landing says
 * nothing about the work of another review or on another branch.
 * @param {string} target - Landing branch
 * @param {Job} job - Job or member of its review
 * @param {string} sha - Reviewed commit */
const proofKey = (target, job, sha) =>
  JSON.stringify([target, rootOf(job), sha]);

/** A record counts only while the commit it names is in the history of its
 * target. Earlier rounds of that work end inside the range its review covered.
 * @param {GitOptions} options - Recovery repository
 * @param {Map<string,string|undefined>} tips - Targets
 * @param {Snapshot} state - Queue records
 * @returns {Promise<Map<string,Proof>>} What landed, by `proofKey` */
async function recorded(options, tips, { landings, jobs }) {
  /** @type {Map<string,Proof>} */
  const proofs = new Map();
  for (const { base, entry, repaired } of landings) {
    const { id, candidate, head, reviewedBase } = entry;
    const tip = tips.get(base);
    if (!tip || !candidate) {
      continue;
    }
    const there = await includesCommit(options, tip, candidate);
    if (!there) {
      continue;
    }
    const at = entry.finishedAt ?? entry.reviewedAt;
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
  }
  return proofs;
}

/** Work that a person landed in a commit of their own has no record. It counts
 * only if merging the branch would change nothing, whichever of its commits the
 * target may already know. A single start could hide what a later commit removes.
 * @param {GitOptions} options - Recovery repository
 * @param {string} tip - Target
 * @param {string} sha - Branch
 * @returns {Promise<string|undefined>} Why nothing would be lost */
async function onTarget(options, tip, sha) {
  const missing = await git(
    ['rev-list', '--boundary', '--reverse', sha, `^${tip}`, '--'],
    options
  );
  const commits = missing.split('\n').filter(Boolean);
  if (!commits.length) {
    return 'landed';
  }
  const fork = commits.find(commit => commit.startsWith('-'))?.slice(1);
  if (!fork) {
    // The histories share no commit.
    return;
  }
  const trees = await git(
    ['rev-parse', ...[fork, sha, tip].map(commit => `${commit}^{tree}`)],
    options
  );
  const [before, after, target] = trees.trim().split('\n');
  if (before === after) {
    return;
  }
  for (const start of commits.map(commit => commit.replace(/^-/, ''))) {
    const merged = await gitTry(
      ['merge-tree', '--write-tree', `--merge-base=${start}`, tip, sha],
      options
    );
    if (merged?.trim() !== target) {
      return;
    }
  }
  return 'already on the target';
}

/** Results by archive and target, then by branch commit. They depend on nothing
 * but the two commits, so a backlog that cannot be cleaned up costs little per
 * sweep.
 * @type {Map<string,{tip:string|undefined,reasons:Map<string,string|undefined>}>} */
const checked = new Map();

/** @param {GitOptions} options - Recovery repository
 * @param {string} target - Branch
 * @param {string|undefined} tip - Its commit
 * @returns {Map<string,string|undefined>} What is known about that commit */
function resultsOf({ cwd }, target, tip) {
  const key = JSON.stringify([cwd, target]);
  let known = checked.get(key);
  if (!known || known.tip !== tip) {
    known = { tip, reasons: new Map() };
    checked.set(key, known);
  }
  return known.reasons;
}

/** The branch a job's work is for. A repair, a rerun or a job on top of another
 * can name a commit or a job branch instead, so the work it came from tells.
 * @param {Job} job - Owner of a branch
 * @param {Snapshot['jobs']} jobs - Project history
 * @param {string} base - Default branch
 * @returns {string} Its target */
function targetOf(job, jobs, base) {
  const seen = new Set();
  /** @type {Job|undefined} */
  let next = job;
  while (next && !seen.has(next)) {
    seen.add(next);
    const { targetBranch, rerunOf } = next.metadata;
    const ref = branchName(String(targetBranch ?? next.baseRef ?? ''));
    const below = jobBranch.exec(ref)?.[1];
    if (ref && !below && !revision.test(ref)) {
      return ref;
    }
    next = jobs.get(below ?? next.parentId ?? String(rerunOf));
  }
  return base;
}

/** @param {Remote} remote - Recovery repository
 * @param {Finished[]} finished - Branches nothing else needs
 * @param {Snapshot} state - Dependencies
 * @returns {Promise<(row:Finished)=>Promise<Proof|undefined>>} Whether the target has the work of a branch */
async function prover({ options, url }, finished, state) {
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
  /** @param {string} target - Branch */
  const known = target => resultsOf(options, target, tips.get(target));
  const unknown = finished.filter(
    ({ branch, target }) => !known(target).has(branch.commit.sha)
  );
  const heads = [...new Set(unknown.map(({ branch }) => branch.commit.sha))];
  for (let i = 0; i < heads.length; i += 100) {
    await fetchTips(options, url, heads.slice(i, i + 100));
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
    if (tip && !reasons.has(sha)) {
      const found = await onTarget(options, tip, sha);
      reasons.set(sha, found);
    }
    const reason = reasons.get(sha);
    return reason ? { reason } : undefined;
  };
}

/** Work somebody landed outside the queue has no landing time, and its job can
 * be long over by then. The first look that finds it on the target counts.
 * @param {Finished} row - Branch whose work is on its target
 * @param {Sightings[string]|undefined} known - Earlier look
 * @param {number} now - Current time
 * @returns {Sightings[string]} When it was first seen there */
function sighting({ branch, target }, known, now) {
  const { sha } = branch.commit;
  return known?.sha === sha && known.target === target
    ? known
    : { sha, target, at: now };
}

/** Only work that is on its target loses its branch.
 * @param {Remote} remote - Recovery repository
 * @param {Branch[]} branches - Host inventory
 * @param {Snapshot} state - Dependencies
 * @param {Settings} settings - Current rules */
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
    const { name } = branch;
    const job = namedJob(name, state.jobs);
    const reason = kept(branch, job, state, { ...settings, protectedRef });
    if (reason || !job) {
      keep.push({ name, reason: reason ?? 'no matching job' });
    } else {
      const target = targetOf(job, state.jobs, settings.base);
      finished.push({ branch, job, target });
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
