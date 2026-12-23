import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { VespiaryError, conflict, isVespiaryError } from '#core/errors.mjs';
import { git, gitEnvironmentFrom } from '#executor/git.mjs';
import {
  DEFAULT_BRANCH_PREFIX,
  FALLBACK_BRANCH_PREFIX,
} from '#services/constants.mjs';
import { assertJobBranch } from '#services/job-branch.mjs';

import { landingTip, landingUnits } from './batch.mjs';
import { ownPart } from './contributors.mjs';
import { fastForward } from './fast-forward.mjs';
import { buildGrant, releaseGrants } from './grant.mjs';
import { hostDeps } from './host-deps.mjs';
import { assertStands } from './landing-approval.mjs';
import { assertLease, leaseKey } from './queue-lease.mjs';
import { policyFor } from './queue-policy.mjs';
import { readLane, reviewed } from './queue-state.mjs';
import { SettingsChanged, settingsChanged } from './queue-terms.mjs';
import { assertApprovals, replaced } from './range-approval.mjs';
import { assertOrigins, origins } from './repair-origin.mjs';
import { assertPolicy } from './repair.mjs';
import { requiredCheckReader } from './required-reader.mjs';
import { candidateOf, landingMethod } from './reviewed-range.mjs';
import { prepareTransport } from './transport.mjs';
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Entry,Lane} from './merge.mjs' */

/** @typedef {{lane:Lane,entry:Entry,cleanup:AsyncDisposableStack}} QueueWork */

/** Earlier work that lands with an entry: what its combined range adds, and
 * check repairs, unless the queue found that the entry does not hold them.
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Approved work
 * @returns {Entry[]} The entries it replaced */
function carried(lane, { range, repairs, ...entry }) {
  const heads = new Set(range?.bases.slice(0, -1));
  return replaced(lane, entry).filter(
    ({ id, head, gate }) =>
      heads.has(head) || (gate?.of && (repairs?.includes(id) ?? true))
  );
}

/** Who allows an entry to land. A standing grant must cover the entry and all
 * that lands with it. A waived review leaves a changed patch to the owner.
 * @param {Lane} lane - Current queue and grant
 * @param {Entry} entry - Tested candidate
 * @param {number} now - Current time
 * @param {Pick<Awaited<ReturnType<typeof policyFor>>,'approvalMode'|'autoLandAfterRepair'>} policy - Queue requirements
 * @returns {string|undefined} Nobody if it needs a decision */
export function approver(lane, entry, now, policy) {
  const { repair, candidate } = entry;
  if (
    entry.approved &&
    entry.approvedBase === entry.base &&
    entry.approvedHead === candidate
  ) {
    return entry.approved;
  }
  const { grant } = lane;
  const vetted =
    !repair ||
    repair.report.equivalent === true ||
    Boolean(candidate && repair.approved === candidate);
  const parts = [entry, ...carried(lane, entry)];
  const repaired = repair || parts.some(({ gate }) => gate?.of);
  if (
    !grant ||
    grant.until <= now ||
    policy.approvalMode !== 'standing' ||
    !vetted ||
    (!policy.autoLandAfterRepair && repaired)
  ) {
    return;
  }
  const covered = parts.every(
    part => !ownPart(part, grant.actor) && grant.since <= part.reviewedAt
  );
  return covered ? grant.actor : undefined;
}
/** @typedef {{ctx:ModuleContext,project:Project,state:Lane,policy:Awaited<ReturnType<typeof policyFor>>,options:import('#executor/types.d.ts').GitOptions}} Authority */

/** Every member of a batch needs its own current review and approval.
 * @param {Authority} authority - Current settings and queue
 * @param {Entry} entry - Entry as it was tested */
async function authorizeEntry(authority, entry) {
  const { ctx, project, state, policy, options } = authority;
  const { services } = ctx;
  const active = state.entries.find(e => e.id === entry.id);
  const job = await services.jobs.get(entry.id);
  const review = await reviewed(ctx, project, job);
  if (
    active?.state !== 'landing' ||
    active.inFlight !== entry.inFlight ||
    active.candidate !== entry.candidate ||
    active.base !== entry.base ||
    active.reviewedBase !== entry.reviewedBase ||
    active.actor !== entry.actor ||
    review.id !== entry.review ||
    job.metadata.commit !== entry.head ||
    approver(state, active, ctx.clock.now(), policy) !== entry.actor
  ) {
    throw conflict('Landing authorization changed');
  }
  await assertApprovals(ctx, project, state, active);
  await assertPolicy(ctx, active, policy, true);
  await assertOrigins(ctx, project, state, active);
  for (const { id, head } of [entry, ...origins(state, active)]) {
    const work = await services.jobs.get(id);
    const { branch, tip } = await reviewedTip(project.source, work, options);
    if (tip !== head) {
      await services.reviews.observe(project.id, branch, tip);
      throw conflict('Reviewed branch moved');
    }
  }
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {Lane} lane - Target
 * @param {{entry:Entry,options:import('#executor/types.d.ts').GitOptions}} target - Leader transport
 */
async function authorize(ctx, project, lane, { entry, options }) {
  const fresh = await ctx.services.projects.get(project.id);
  const state = await readLane(ctx, fresh, lane.base);
  const policy = await policyFor(ctx, fresh);
  await assertLease(ctx, leaseKey(project.source, lane.base), entry.inFlight);
  const leader = await ctx.verifyLeader();
  if (state.terms !== lane.terms) {
    throw new SettingsChanged();
  }
  const saved = state.entries.find(e => e.id === entry.id);
  if (
    !leader ||
    state.paused ||
    state.key !== lane.key ||
    JSON.stringify(saved?.batch) !== JSON.stringify(entry.batch)
  ) {
    throw conflict('Landing authorization changed');
  }
  const authority = { ctx, project: fresh, state, policy, options };
  for (const item of landingUnits(lane, entry)) {
    try {
      await authorizeEntry(authority, item);
    } catch (error) {
      if (entry.batch && isVespiaryError(error)) {
        throw new VespiaryError(error.code, error.message, {
          cause: error,
          details: { member: item.id },
        });
      }
      throw error;
    }
  }
  // Reading the remote takes a while.
  const changed = await settingsChanged(ctx, lane);
  if (changed) {
    throw new SettingsChanged();
  }
  for (const item of landingUnits(lane, entry)) {
    await assertStands(ctx, lane, item);
  }
}
/** The reviewed work branch: the job's own, else the name the executor chose.
 * @param {string} source - Project remote
 * @param {{id:string,branch:string|null,metadata:{commit?:unknown}}} job - Reviewed work
 * @param {import('#executor/types.d.ts').GitOptions} options - Private repo */
export async function reviewedTip(source, job, options) {
  if (job.branch) {
    const tip = await readBase(source, job.branch, options);
    return { branch: job.branch, tip };
  }
  const names = [
    `${DEFAULT_BRANCH_PREFIX}${job.id}`,
    `${FALLBACK_BRANCH_PREFIX}${job.id}`,
  ];
  const found = [];
  for (const branch of names) {
    const tip = await readBase(source, branch, options).catch(() => null);
    if (tip) {
      found.push({ branch, tip });
    }
  }
  if (!found.length) {
    throw conflict('Missing or symbolic base');
  }
  return found.find(item => item.tip === job.metadata.commit) ?? found[0];
}
/** @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {AsyncDisposableStack} cleanup - Temporary credentials
 * @param {Entry & {push?:boolean}} entry - Work, and whether it is about to be pushed. Only that belongs in the audit log
 */
export async function access(ctx, project, cleanup, entry) {
  const { services, log } = ctx;
  const deps = { services, log, host: hostDeps(ctx) };
  const jobId = `merge-${entry.id}`;

  /** @param {()=>Promise<void>} dispose - Release one temporary resource */
  function defer(dispose) {
    cleanup.defer(async () => {
      try {
        await dispose();
      } catch (error) {
        ctx.log.warn({ err: error, job: entry.id }, 'Merge cleanup failed');
      }
    });
  }
  defer(async () => {
    await releaseGrants(deps, jobId);
  });
  const grant = await buildGrant(deps, {
    jobId,
    projectId: project.id,
    purpose: 'push',
    mode: 'rw',
    record: Boolean(entry.push),
  });
  const transport = await prepareTransport(ctx.paths.home, grant.transport);
  defer(transport.dispose);
  const cwd = await mkdtemp(join(ctx.paths.home, 'land-'));
  defer(() => rm(cwd, { recursive: true, force: true }));
  const options = {
    cwd,
    env: { ...gitEnvironmentFrom(ctx.env ?? process.env), ...transport.env },
    timeoutMs: 120000,
  };
  return { grant, options };
}
/** @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {QueueWork} work - Current entry and resources held until persistence
 */
export async function remote(ctx, project, { lane, entry, cleanup }) {
  const { grant, options } = await access(ctx, project, cleanup, {
    ...entry,
    push: entry.state === 'landing',
  });
  const { source } = project;
  /** Read the advertised base with the same grant. */
  const current = () => readBase(source, lane.base, options);
  const before = await current();
  if (entry.state !== 'landing' || before !== entry.base) {
    return before;
  }
  const units = landingUnits(lane, entry);
  const { candidate: head, branch } = landingTip(lane, entry);
  const expected = entry.base;
  if (!head || !branch || !entry.actor) {
    throw conflict('Missing candidate');
  }
  const policy = await policyFor(ctx, project);
  const target = { source, base: lane.base, head, expected };
  const publicKey = await signer(ctx, grant);
  const result = await fastForward(
    options,
    {
      ...target,
      transport: grant.transport,
      branch,
      // Only a single commit can use a host API that cannot pin the old tip.
      method:
        units.length > 1 ? 'batch' : landingMethod(entry, policy.mergeMethod),
      parts: units.map(item => candidateOf(item, policy.mergeMethod)),
      verify: policy.requireSignature,
      publicKey,
    },
    () => authorize(ctx, project, lane, { entry, options })
  );
  if (!result) {
    return current();
  }
  const tip = await reconcile(current, target, result);
  if (tip !== head) {
    return tip;
  }
  for (const item of units) {
    if (!result.confirmed) {
      item.reason = `landed (read-back), ${result.status}`;
    }
    if (item.direct || !item.branch || !item.candidate) {
      continue;
    }
    const landed = {
      source,
      branch: item.branch,
      head: item.candidate,
      id: item.integration ?? item.id,
    };
    cleanup.defer(() => cleanupBranch(ctx, { grant, options }, lane, landed));
  }
  return head;
}

/** @param {ModuleContext} ctx - Leader
 * @param {Awaited<ReturnType<typeof access>>['grant']} grant - Project access */
export async function signer(ctx, grant) {
  const { signing } = await ctx.services.settings.get('executor');
  return grant.signing?.publicKey ?? signing.publicKey;
}

/** Never resend an update after losing its outcome. */
export class UnknownSwap extends Error {
  /** @param {string} [details] - Safe swap diagnostics */
  constructor(details = '') {
    super(
      `Unknown landing outcome. Verify the remote base before continuing. ${details}`.trim()
    );
  }
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {Lane} lane - Protected branch
 * @param {Entry} entry - Tested candidate */
export async function ciReady(ctx, project, lane, entry) {
  const ready = await requiredCheckReader(ctx, project, lane.base);
  const policy = await policyFor(ctx, project);
  if (policy.pauseOnRedBase && entry.base) {
    try {
      const green = await ready(entry.base);
      if (!green) {
        return false;
      }
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes('Required CI failed')
      ) {
        lane.paused = true;
        throw conflict(`Base ${error.message}`);
      }
      throw error;
    }
  }
  return ready(entry.candidate ?? '');
}
/** @param {ModuleContext} ctx - Leader
 * @param {Awaited<ReturnType<typeof access>>} accessData - Grant
 * @param {Lane} lane - Current queue
 * @param {{source:string,branch:string,head:string,id:string}} target - Landed work */
async function cleanupBranch(
  ctx,
  { grant, options },
  lane,
  { source, branch, head, id }
) {
  if (isIntegrationBranch(branch, id) && branch !== lane.base) {
    try {
      assertJobBranch(branch, grant.branchRules);
      const topic = `refs/heads/${branch}`;
      await git(
        [
          'push',
          '--no-follow-tags',
          `--force-with-lease=${topic}:${head}`,
          '--',
          source,
          `:${topic}`,
        ],
        options
      );
    } catch {
      ctx.log.warn(
        { job: id },
        'Landed but could not delete integration branch'
      );
    }
  }
}
/** @param {string} source - Project remote
 * @param {string} base - Target branch
 * @param {import('#executor/types.d.ts').GitOptions} options - Private repo */
export async function readBase(source, base, options) {
  const ref = `refs/heads/${base}`;

  const out = await git(['ls-remote', '--symref', source, ref], options);
  const sha = out.trim().split('\t')[0];
  if (!/^[a-f0-9]{40}$/.test(sha) || out.trim() !== `${sha}\t${ref}`) {
    throw conflict('Missing or symbolic base');
  }
  return sha;
}
/** Only a verified move after an explicit refusal permits a retry.
 * @param {()=>Promise<string>} current - Read back the base
 * @param {{head:string,expected:string}} target - Verified pair
 * @param {Awaited<ReturnType<typeof import('./swap.mjs').swap>>} result - Update diagnostics */
export async function reconcile(current, { head, expected }, result) {
  const observed = await current().catch(() => undefined);
  if (
    observed === head ||
    (result.refused && observed && observed !== expected)
  ) {
    return observed;
  }
  throw new UnknownSwap(
    `observed base ${observed ?? 'unreadable'}, candidate ${head}, old base ${expected}, ${result.status}`
  );
}

/** @param {string} branch - Published ref
 * @param {string} id - Executor job */
function isIntegrationBranch(branch, id) {
  return branch === `vespiary/${id}` || branch === `vespiary-${id}`;
}

/** @param {import('#executor/types.d.ts').GitOptions} options - Private repository
 * @param {string} source - Project remote
 * @param {string} base - Protected branch
 * @param {string} tip - Advertised commit */
export async function fetchHistory(options, source, base, tip) {
  await git(
    ['fetch', '--no-tags', '--', source, `refs/heads/${base}`],
    options
  );
  const shallow = await git(['rev-parse', '--is-shallow-repository'], options);
  if (shallow.trim() !== 'false') {
    throw conflict('Incomplete history');
  }
  const fetched = await git(['rev-parse', 'FETCH_HEAD'], options);
  if (fetched.trim() !== tip) {
    throw conflict('Base moved during reconciliation');
  }
}
