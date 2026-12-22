import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { conflict } from '#core/errors.mjs';
import { runCommand } from '#core/process.mjs';
import { git, gitEnvironmentFrom } from '#executor/git.mjs';
import {
  DEFAULT_BRANCH_PREFIX,
  FALLBACK_BRANCH_PREFIX,
} from '#services/constants.mjs';
import { assertJobBranch } from '#services/job-branch.mjs';

import { fastForward } from './fast-forward.mjs';
import { buildGrant, releaseGrants } from './grant.mjs';
import { hostDeps } from './host-deps.mjs';
import { assertLease, leaseKey } from './queue-lease.mjs';
import { policyFor } from './queue-policy.mjs';
import { readLane, reviewed } from './queue-state.mjs';
import { allowGrant } from './repair-policy.mjs';
import { assertPolicy } from './repair.mjs';
import { requiredCheckReader } from './required-reader.mjs';
import { prepareTransport } from './transport.mjs';
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Entry,Lane} from './merge.mjs' */

/** @typedef {{lane:Lane,entry:Entry,cleanup:AsyncDisposableStack}} QueueWork */

/** @param {Lane} lane - Current policy
 * @param {Entry} entry - Tested candidate
 * @param {number} now - Current time
 * @param {boolean} [standing] - Whether the policy accepts grants */
export function approver(lane, entry, now, standing = true) {
  return (
    (entry.approvedBase === entry.base && entry.approvedHead === entry.candidate
      ? entry.approved
      : undefined) ??
    (standing &&
    lane.grant &&
    lane.grant.actor !== entry.author &&
    lane.grant.actor !== entry.requester &&
    lane.grant.until > now &&
    lane.grant.since <= entry.reviewedAt
      ? lane.grant.actor
      : undefined)
  );
}
/** @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {Lane} lane - Target
 * @param {{entry:Entry,options:import('#executor/types.d.ts').GitOptions}} target - Leader transport
 */
async function authorize(ctx, project, lane, { entry, options }) {
  const { services } = ctx;
  const fresh = await services.projects.get(project.id);
  const state = await readLane(ctx, fresh, lane.base);
  const policy = await policyFor(ctx, fresh);
  const active = state.entries.find(e => e.id === entry.id);
  const job = await services.jobs.get(entry.id);
  const review = await reviewed(ctx, fresh, job);
  await assertLease(ctx, leaseKey(project.source, lane.base), entry.inFlight);
  const leader = await ctx.verifyLeader();
  if (
    !leader ||
    state.paused ||
    state.key !== lane.key ||
    active?.state !== 'landing' ||
    active.inFlight !== entry.inFlight ||
    active.candidate !== entry.candidate ||
    active.base !== entry.base ||
    active.actor !== entry.actor ||
    review.id !== entry.review ||
    job.metadata.commit !== entry.head ||
    approver(state, active, ctx.clock.now(), allowGrant(policy, active)) !==
      entry.actor
  ) {
    throw conflict('Landing authorization changed');
  }
  await assertPolicy(ctx, active, policy, true);
  const { branch, tip } = await reviewedTip(fresh.source, job, options);
  if (tip !== entry.head) {
    await services.reviews.observe(project.id, branch, tip);
    throw conflict('Reviewed branch moved');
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
 * @param {Entry} entry - Work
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
  const { grant, options } = await access(ctx, project, cleanup, entry);
  const { source } = project;
  /** Read the advertised base with the same grant. */
  const current = () => readBase(source, lane.base, options);
  const before = await current();
  if (entry.state !== 'landing' || before !== entry.base) {
    return before;
  }
  const { candidate: head, branch, base: expected } = entry;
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
      method: entry.direct ? 'direct' : policy.mergeMethod,
      reviewed: entry.head,
      reviewedBase: entry.reviewedBase,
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
  if (!result.confirmed) {
    entry.reason = `landed (read-back), ${result.status}`;
  }
  if (entry.direct) {
    return head;
  }
  cleanup.defer(() =>
    cleanupBranch(ctx, { grant, options }, lane, {
      source,
      branch,
      head,
      id: entry.integration ?? entry.id,
    })
  );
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
  await using cleanup = new AsyncDisposableStack();
  const ready = await requiredCheckReader(ctx, project, lane.base, async () => {
    const { grant } = await access(ctx, project, cleanup, entry);
    return grant.transport;
  });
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

/** Read only the protected branch. The integration branch may already be gone.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} project - Pinned remote
 * @param {Lane} lane - Protected branch
 * @param {Entry} entry - Ambiguous landing */
export async function inspectCandidate(ctx, project, lane, entry) {
  await using cleanup = new AsyncDisposableStack();
  const { options } = await access(ctx, project, cleanup, entry);
  const { source } = project;
  const candidate = entry.candidate;
  if (!candidate) {
    throw conflict('Missing candidate');
  }
  const tip = await readBase(source, lane.base, options);
  if (tip === candidate) {
    return {
      tip,
      outcome: 'landed',
      explanation: 'The remote tip matches the candidate exactly.',
    };
  }
  await git(['init', '--bare', '--quiet'], options);
  await fetchHistory(options, source, lane.base, tip);
  const included = await includesCommit(options, tip, candidate);
  if (!included) {
    return {
      tip,
      outcome: 'not-landed',
      explanation:
        'The remote history excludes the candidate. Confirm no push is still in flight before requeuing.',
    };
  }
  if (entry.state !== 'unknown: verify' || !entry.base || tip === entry.base) {
    throw conflict('Cannot confirm a descendant for this entry');
  }
  const advanced = await includesCommit(options, tip, entry.base);
  if (!advanced) {
    throw conflict('Remote history does not contain the recorded base');
  }
  return {
    tip,
    outcome: 'landed-descendant',
    explanation:
      'The branch advanced beyond the candidate. The tip descends from both the candidate and the recorded base. Marking it landed keeps later commits and prevents replay.',
  };
}

/** @param {import('#executor/types.d.ts').GitOptions} options - Private repository
 * @param {string} tip - Verified remote base
 * @param {string} candidate - Commit to locate */
export async function includesCommit(options, tip, candidate) {
  const probe = await runCommand(
    'git',
    ['cat-file', '--batch-check=%(objecttype)'],
    { ...options, input: `${candidate}\n` }
  );
  if (probe.code !== 0) {
    throw conflict('Cannot inspect candidate');
  }
  if (probe.stdout.trim() === `${candidate} missing`) {
    return false;
  }
  if (probe.stdout.trim() !== 'commit') {
    throw conflict('Invalid candidate');
  }
  const ancestry = await runCommand(
    'git',
    ['merge-base', '--is-ancestor', candidate, tip],
    options
  );
  if (ancestry.code !== 0 && ancestry.code !== 1) {
    throw conflict('Cannot verify remote ancestry');
  }
  return ancestry.code === 0;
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
