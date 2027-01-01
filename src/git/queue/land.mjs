/** @import { GitGrant } from '../types.d.ts' */

import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { VespiaryError, conflict, isVespiaryError } from '#core/errors.mjs';
import { git, gitEnvironmentFrom } from '#executor/git.mjs';
import {
  DEFAULT_BRANCH_PREFIX,
  FALLBACK_BRANCH_PREFIX,
} from '#services/constants.mjs';
import { assertJobBranch } from '#services/job-branch.mjs';

import { qualifiedBranchName } from '../branches/work-target.mjs';
import { replaced } from '../ci/replaced.mjs';
import { buildGrant, releaseGrants } from '../grant.mjs';
import { hostDeps } from '../host-deps.mjs';
import { prepareTransport } from '../transport.mjs';
import { countedApprovals } from './approvals.mjs';
import { landingTip, landingUnits } from './batch.mjs';
import { ORCHESTRATOR } from './constants.mjs';
import { fastForward } from './fast-forward.mjs';
import { ApprovalEnded, assertStands, takeBack } from './landing-approval.mjs';
import { assertLease, leaseKey } from './lease.mjs';
import { switchedOn } from './orchestrator-approval.mjs';
import { policyFor } from './policy.mjs';
import { recordPublication } from './publications.mjs';
import { assertApprovals } from './range-approval.mjs';
import { assertOrigins, origins } from './repair-origin.mjs';
import { assertPolicy } from './repair.mjs';
import { candidateOf, landingMethod } from './reviewed-range.mjs';
import { checkRevocation } from './revocation.mjs';
import { holdGranted, needsReviewDecision } from './standing-grant.mjs';
import { readLane, reviewed } from './state.mjs';
import { SettingsChanged, settingsChanged } from './terms.mjs';

/** @import { GitOptions } from '#executor/types.d.ts' */
/** @import { swap } from '../swap.mjs' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Entry,Lane} from './merge.mjs' */

/** @typedef {{lane:Lane,entry:Entry,cleanup:AsyncDisposableStack}} QueueWork */

/** @typedef {{ctx:ModuleContext,project:Project,state:Lane,policy:Awaited<ReturnType<typeof policyFor>>,options:GitOptions}} Authority */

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
    job.metadata.commit !== entry.head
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
 * @param {{entry:Entry,options:GitOptions}} target - Leader transport
 */
async function authorize(ctx, project, lane, { entry, options }) {
  const fresh = await ctx.services.projects.get(project.id);
  const policy = await policyFor(ctx, fresh);
  // Asks the host, which takes a while, so every other check comes after it.
  const held = await holdGranted(ctx, fresh, { lane, entry }, policy);
  if (held) {
    takeBack(lane, entry);
    throw new ApprovalEnded();
  }
  const state = await readLane(ctx, fresh, lane.base);
  await assertLease(ctx, leaseKey(project.source, lane.base), entry.inFlight);
  const leader = await ctx.verifyLeader();
  if (state.terms !== lane.terms) {
    throw new SettingsChanged();
  }
  checkRevocation({ lane, entry }, state, ctx.clock.now());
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
  await confirmGrant(authority, lane, entry);
}

/** Reading the remote takes a while. Check review history, rights and
 * revocation again after checking all branches. An approval that stopped
 * counting meanwhile leaves its work to the grant.
 * @param {Authority} authority - Current settings and project
 * @param {Lane} lane - Queue at selection
 * @param {Entry} entry - Single entry or batch leader */
async function confirmGrant({ ctx, project, policy }, lane, entry) {
  const changed = await settingsChanged(ctx, lane);
  if (changed) {
    throw new SettingsChanged();
  }
  let granted = false;
  let orchestrated = false;
  for (const item of landingUnits(lane, entry)) {
    orchestrated ||= item.actor === ORCHESTRATOR;
    const { kept } = await countedApprovals(ctx, lane, item);
    if (!kept.some(({ by }) => by === item.actor)) {
      // The orchestrator holds no grant that could be revoked.
      granted ||= item.actor !== ORCHESTRATOR;
      const required = await needsReviewDecision(ctx, lane, item);
      if (required) {
        takeBack(lane, entry);
        throw new ApprovalEnded();
      }
    }
    await assertStands(ctx, lane, item, policy);
  }
  if (granted) {
    const latest = await readLane(ctx, project, lane.base);
    checkRevocation({ lane, entry }, latest, ctx.clock.now(), granted);
  }
  // Last: somebody can turn the switch off during all of the reads above.
  if (orchestrated) {
    const on = await switchedOn(ctx, lane);
    if (!on) {
      takeBack(lane, entry);
      throw new ApprovalEnded();
    }
  }
}
/** The reviewed work branch: the job's own, else the name the executor chose.
 * @param {string} source - Project remote
 * @param {{id:string,branch:string|null,metadata:{commit?:unknown}}} job - Reviewed work
 * @param {GitOptions} options - Private repo
 * @returns {Promise<{ branch: string; tip: string; }>}
 * The candidate branch and tip, preferring the published commit when found.
 */
export async function reviewedTip(source, job, options) {
  if (job.branch) {
    const tip = await readRemoteBranch(source, job.branch, options);
    return { branch: job.branch, tip };
  }
  const names = [
    `${DEFAULT_BRANCH_PREFIX}${job.id}`,
    `${FALLBACK_BRANCH_PREFIX}${job.id}`,
  ];
  const found = [];
  for (const branch of names) {
    const tip = await readRemoteBranch(source, branch, options).catch(
      () => null
    );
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
 * @returns {Promise<{ grant: GitGrant; options: { cwd: string; env: { [x: string]: string; }; timeoutMs: number; }; }>}
 * The grant and Git command options scoped to the destination.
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
 * @returns {Promise<string>}
 * The observed live protected tip from the applicable transport.
 */
export async function remote(ctx, project, { lane, entry, cleanup }) {
  const { grant, options } = await access(ctx, project, cleanup, {
    ...entry,
    push: entry.state === 'landing',
  });
  const { source } = project;
  /**
   * Read the advertised base with the same grant.
   * @returns {Promise<string>}
   * The exact commit currently advertised for the lane's base.
   */
  const current = () => readBase(source, lane.base, options);
  const before = await current();
  if (entry.state !== 'landing' || before !== entry.base) {
    return before;
  }
  const units = landingUnits(lane, entry);
  const { candidate: head, branch } = landingTip(lane, entry);
  if (!head || !branch || !entry.actor) {
    throw conflict('Missing candidate');
  }
  const policy = await policyFor(ctx, project);
  const base = qualifiedBranchName(lane.base);
  const target = { source, base, head, expected: entry.base };
  const publicKey = await signer(ctx, grant);
  const result = await fastForward(
    options,
    {
      ...target,
      names: { services: ctx.services, source, identity: grant.identity },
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
  await recordPublication(ctx, project.id, { ...target, ...result }, options);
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
 * @param {Awaited<ReturnType<typeof access>>['grant']} grant - Project access
 * @returns {Promise<string | null>}
 * The granted public key, with the configured key as fallback.
 */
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
 * @param {Awaited<ReturnType<typeof access>>} accessData - Grant
 * @param {Lane} lane - Current queue
 * @param {{source:string,branch:string,head:string,id:string}} target - Landed work */
async function cleanupBranch(
  ctx,
  { grant, options },
  lane,
  { source, branch, head, id }
) {
  if (
    isIntegrationBranch(branch, id) &&
    branch !== qualifiedBranchName(lane.base)
  ) {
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
      await replaced(
        ctx.services.kv,
        { id: lane.project, source },
        branch,
        head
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
 * @param {GitOptions} options - Private repo
 * @returns {Promise<string>} The validated object ID advertised for the base.
 */
export function readBase(source, base, options) {
  return readRemoteBranch(source, qualifiedBranchName(base), options);
}

/** @param {string} source - Project remote
 * @param {string} branch - Literal branch name
 * @param {GitOptions} options - Private repo
 * @returns {Promise<string>} Exact advertised tip */
async function readRemoteBranch(source, branch, options) {
  const ref = `refs/heads/${branch}`;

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
 * @param {Awaited<ReturnType<typeof swap>>} result - Update diagnostics
 * @returns {Promise<string>}
 * The observed result used to decide whether the refusal is safe to retry.
 */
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
 * @param {string} id - Executor job
 * @returns {boolean}
 * True for the current or legacy integration branch name for the entry.
 */
function isIntegrationBranch(branch, id) {
  return branch === `vespiary/${id}` || branch === `vespiary-${id}`;
}

/** @param {GitOptions} options - Private repository
 * @param {string} source - Project remote
 * @param {string} base - Protected branch
 * @param {string} tip - Advertised commit
 * @returns {Promise<string>} Its tree */
export async function fetchHistory(options, source, base, tip) {
  await git(
    [
      'fetch',
      '--no-tags',
      '--',
      source,
      `refs/heads/${qualifiedBranchName(base)}`,
    ],
    options
  );
  const state = await git(
    ['rev-parse', '--is-shallow-repository', 'FETCH_HEAD', 'FETCH_HEAD^{tree}'],
    options
  );
  const [shallow, fetched, tree] = state.trim().split('\n');
  if (shallow !== 'false') {
    throw conflict('Incomplete history');
  }
  if (fetched !== tip) {
    throw conflict('Base moved during reconciliation');
  }
  return tree;
}
