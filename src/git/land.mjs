import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { conflict, isVespiaryError } from '#core/errors.mjs';
import { runCommand } from '#core/process.mjs';
import { git, gitEnvironmentFrom } from '#executor/git.mjs';
import { assertJobBranch } from '#services/job-branch.mjs';

import { fastForward } from './fast-forward.mjs';
import { buildGrant, releaseGrants } from './grant.mjs';
import { hostDeps } from './host-deps.mjs';
import { assertLease, leaseKey } from './queue-lease.mjs';
import { policyFor } from './queue-policy.mjs';
import { readLane, reviewed } from './queue-state.mjs';
import { requiredCI } from './required-ci.mjs';
import { prepareTransport } from './transport.mjs';
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Entry,Lane} from './merge.mjs' */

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
 * @param {Entry} entry - Work
 */
async function authorize(ctx, project, lane, entry) {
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
    approver(
      state,
      active,
      ctx.clock.now(),
      policy.approvalMode === 'standing'
    ) !== entry.actor
  ) {
    throw conflict('Landing authorization changed');
  }
}
/** @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {AsyncDisposableStack} cleanup - Temporary credentials
 * @param {Entry} entry - Work
 */
async function access(ctx, project, cleanup, entry) {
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
 * @param {Lane} lane - Target
 * @param {Entry} entry - Work
 */
export async function remote(ctx, project, lane, entry) {
  await using cleanup = new AsyncDisposableStack();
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
  const settings = await ctx.services.settings.get('executor');
  const policy = await policyFor(ctx, project);
  const target = { source, base: lane.base, head, expected };
  let attempted = false;
  let diagnostic;
  try {
    const old = await fastForward(
      options,
      {
        ...target,
        transport: grant.transport,
        branch,
        method: policy.mergeMethod,
        reviewed: entry.head,
        verify: policy.requireSignature,
        publicKey: grant.signing?.publicKey ?? settings.signing.publicKey,
      },
      async () => {
        await authorize(ctx, project, lane, entry);
        attempted = true;
      }
    );
    if (!old) {
      const latest = await current();
      return latest;
    }
  } catch (error) {
    if (!attempted) {
      throw error;
    }
    diagnostic = pushDiagnostic(error);
  }
  const tip = await reconcile(current, options, target);
  if (tip !== head) {
    return tip;
  }
  if (diagnostic) {
    entry.reason = `landed (read-back), ${diagnostic}`;
  }
  await cleanupBranch(ctx, { grant, options }, lane, {
    source,
    branch,
    head,
    id: entry.integration ?? entry.id,
  });
  return head;
}

/** Never resend an update after losing its outcome. */
export class UnknownSwap extends Error {
  /** @param {ErrorOptions} [options] - Read-back failure */
  constructor(options) {
    super(
      'Unknown landing outcome. Verify the remote base before continuing.',
      options
    );
  }
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {Lane} lane - Protected branch
 * @param {Entry} entry - Tested candidate */
export async function ciReady(ctx, project, lane, entry) {
  await using cleanup = new AsyncDisposableStack();
  const { grant } = await access(ctx, project, cleanup, entry);
  const policy = await policyFor(ctx, project);
  if (policy.pauseOnRedBase && entry.base) {
    try {
      const green = await requiredCI(
        project.source,
        lane.base,
        entry.base,
        grant.transport
      );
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
  const ready = await requiredCI(
    project.source,
    lane.base,
    entry.candidate ?? '',
    grant.transport
  );
  return ready;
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
async function readBase(source, base, options) {
  const ref = `refs/heads/${base}`;

  const out = await git(['ls-remote', '--symref', source, ref], options);
  const sha = out.trim().split('\t')[0];
  if (!/^[a-f0-9]{40}$/.test(sha) || out.trim() !== `${sha}\t${ref}`) {
    throw conflict('Missing or symbolic base');
  }
  return sha;
}
/** @param {unknown} error - Unconfirmed swap */
function pushDiagnostic(error) {
  return isVespiaryError(error) && typeof error.details === 'number'
    ? `git exit ${error.details}`
    : 'update unconfirmed';
}

/** Return the candidate if it landed, even if the branch advanced again.
 * @param {()=>Promise<string>} current - Read back the base
 * @param {import('#executor/types.d.ts').GitOptions} options - Private repository
 * @param {{source:string,base:string,head:string,expected:string}} target - Verified pair */
export async function reconcile(
  current,
  options,
  { source, base, head, expected }
) {
  try {
    const latest = await current();
    if (latest === head || latest === expected) {
      return latest;
    }
    await fetchHistory(options, source, base, latest);
    const hasHead = await includesCommit(options, latest, head);
    if (hasHead) {
      return head;
    }
    const hasExpected = await includesCommit(options, latest, expected);
    if (hasExpected) {
      return latest;
    }
  } catch (cause) {
    throw new UnknownSwap({ cause });
  }
  throw new UnknownSwap();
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
export async function containsCandidate(ctx, project, lane, entry) {
  await using cleanup = new AsyncDisposableStack();
  const { options } = await access(ctx, project, cleanup, entry);
  const { source } = project;
  const candidate = entry.candidate;
  if (!candidate) {
    throw conflict('Missing candidate');
  }
  const tip = await readBase(source, lane.base, options);
  if (tip === candidate) {
    return true;
  }
  await git(['init', '--bare', '--quiet'], options);
  await fetchHistory(options, source, lane.base, tip);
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
  const included = await includesCommit(options, tip, candidate);
  return included;
}

/** @param {import('#executor/types.d.ts').GitOptions} options - Private repository
 * @param {string} source - Project remote
 * @param {string} base - Protected branch
 * @param {string} tip - Advertised commit */
async function fetchHistory(options, source, base, tip) {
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

/** @param {import('#executor/types.d.ts').GitOptions} options - Private repository
 * @param {string} tip - Verified remote base
 * @param {string} candidate - Commit to locate */
async function includesCommit(options, tip, candidate) {
  const outsideBase = await git(
    ['rev-list', '--count', candidate, '--not', tip],
    options
  );
  if (!/^\d+$/.test(outsideBase.trim())) {
    throw conflict('Incomplete revision count');
  }
  return outsideBase.trim() === '0';
}
