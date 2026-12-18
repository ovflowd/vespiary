import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { conflict } from '#core/errors.mjs';
import { git } from '#executor/git.mjs';
import { gitEnvironmentFrom } from '#executor/runtime.mjs';

import { fastForward } from './fast-forward.mjs';
import { buildGrant, releaseGrants } from './grant.mjs';
import { hostDeps } from './host-deps.mjs';
import { readLane, reviewed } from './merge.mjs';
import { policyFor } from './queue-policy.mjs';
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
    entry.approved ??
    (standing &&
    lane.grant &&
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
  const leader = await ctx.verifyLeader();
  if (
    !leader ||
    state.paused ||
    state.key !== lane.key ||
    active?.state !== 'landing' ||
    active.candidate !== entry.candidate ||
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

  cleanup.defer(async () => {
    await releaseGrants(deps, jobId);
  });
  const grant = await buildGrant(deps, {
    jobId,
    projectId: project.id,
    purpose: 'push',
    mode: 'rw',
  });
  const transport = await prepareTransport(ctx.paths.home, grant.transport);
  cleanup.defer(transport.dispose);
  const cwd = await mkdtemp(join(ctx.paths.home, 'land-'));
  cleanup.defer(() => rm(cwd, { recursive: true, force: true }));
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
  const { services } = ctx;
  const { grant, options } = await access(ctx, project, cleanup, entry);
  const { source } = project;
  const ref = `refs/heads/${lane.base}`;
  /** Reads the advertised base, including after a lost push reply. */
  const current = async () => {
    const out = await git(['ls-remote', '--symref', source, ref], options);
    const sha = out.trim().split('\t')[0];
    if (!/^[a-f0-9]{40}$/.test(sha) || out.trim() !== `${sha}\t${ref}`) {
      throw conflict('Missing or symbolic base');
    }
    return sha;
  };
  const before = await current();
  if (entry.state !== 'landing' || before !== entry.base) {
    return before;
  }
  const { candidate: head, branch, base: expected } = entry;
  if (!head || !branch || !entry.actor) {
    throw conflict('Missing candidate');
  }
  const settings = await services.settings.get('executor');
  const { requireSignature: verify, mergeMethod: method } = await policyFor(
    ctx,
    project
  );
  try {
    const old = await fastForward(
      options,
      {
        source,
        base: lane.base,
        expected,
        head,
        branch,
        method,
        reviewed: entry.head,
        verify,
        publicKey: grant.signing?.publicKey ?? settings.signing.publicKey,
      },
      () => authorize(ctx, project, lane, entry)
    );
    if (old) {
      return head;
    }
  } catch (error) {
    const latest = await current();
    if (latest === expected) {
      throw error;
    }
    return latest;
  }
  return current();
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {Lane} lane - Protected branch
 * @param {Entry} entry - Tested candidate */
export async function ciReady(ctx, project, lane, entry) {
  await using cleanup = new AsyncDisposableStack();
  const { grant } = await access(ctx, project, cleanup, entry);
  const policy = await policyFor(ctx, project);
  if (policy.pauseOnRedBase && entry.base && !entry.predecessor) {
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
