import { hasErrorCode } from '#core/errors.mjs';
import { createKeyedLocks } from '#core/schedule.mjs';
import { cutText } from '#core/text.mjs';

import { APPLYING_STALE_MS } from './constants.mjs';
import {
  alertOnHostKey,
  projectRemote,
  refreshSnapshot,
  writeTarget,
} from './manager.mjs';
import { withWriteLease } from './write-lease.mjs';
import {
  recordOutcome,
  refuseMissing,
  refuseMoved,
  resultChange,
} from './write-outcome.mjs';
import { applyWrite } from './writes.mjs';

export { approvalHeading, proposeWrite } from './write-proposal.mjs';

/**
 * @import {
 *   FileRemote,
 *   SourceWrite,
 *   SourcesDeps,
 * } from './types.d.ts'
 */

// One write per project at a time, from its conflict check to its new
// snapshot: two approved writes checked side by side could both pass, and
// the later one would overwrite the earlier one's change. This lock keeps
// this node's own sweeps apart; a lease in the store keeps nodes apart.
const applying = createKeyedLocks();

/**
 * Whether a write still goes where its approval said: a remote or project
 * edited since would send new files to a folder the approver never saw.
 *
 * @param {SourceWrite} write - The write
 * @param {FileRemote} remote - The remote as it is now
 * @returns {boolean} True when the target is unchanged
 */
const sameTarget = (write, remote) => {
  const now = writeTarget(remote);

  return (
    write.target.host === now.host &&
    (write.target.port ?? null) === now.port &&
    (write.target.share ?? null) === now.share &&
    write.target.root === now.root
  );
};

/**
 * Applies one approved write: the conflict check, the write, then a fresh
 * snapshot. Its outcome is recorded on the write, audited, and alerted
 * unless it was applied.
 *
 * @param {SourcesDeps} deps - Services, paths, tools, git and clock
 * @param {SourceWrite} write - The write, now `applying`
 * @param {{ signal: AbortSignal, retried: boolean }} run - Aborted when the
 * lease is lost, and whether an earlier attempt was cut off
 * @returns {Promise<SourceWrite>} The write in its final state
 */
const applyOne = async (deps, write, { signal, retried }) => {
  const { services } = deps;
  let project;
  let target;

  try {
    project = await services.projects.get(write.projectId);
    target = await projectRemote(deps, project);
  } catch (error) {
    return refuseMissing(deps, write, { error, retried });
  }

  const { remote, credentials } = target;
  let outcome;

  if (!sameTarget(write, remote)) {
    return refuseMoved(deps, write, { project: project.name, retried });
  }

  try {
    const result = await applyWrite({
      home: deps.paths.home,
      project: project.id,
      repoDir: deps.paths.repo(project.name),
      remote,
      credentials,
      tools: deps.tools,
      git: deps.git,
      sync: project.sync,
      clock: deps.clock,
      write,
      signal,
    });

    outcome = await services.sourceWrites.transition(
      write.id,
      resultChange(result, retried)
    );

    if (result.state === 'applied') {
      await refreshSnapshot(deps, project, { force: true });
    }
  } catch (error) {
    if (outcome) {
      deps.log.warn(
        { err: error, writeId: write.id },
        'the snapshot after a write could not be pulled'
      );
    } else {
      outcome = await services.sourceWrites.transition(write.id, {
        from: ['applying'],
        to: 'failed',
        error: cutText(/** @type {Error} */ (error).message, 1000),
      });
      await alertOnHostKey(deps, remote, error);
    }
  }

  await recordOutcome(deps, { write: outcome, project: project.name });

  return outcome;
};

/**
 * Settles one write by its approval: still pending, nothing; denied or
 * expired, closed; approved, claimed and applied, unless another node is
 * applying a write of the same project, when it waits for a later sweep.
 *
 * @param {SourcesDeps} deps - Services, paths, tools, git, clock and node id
 * @param {SourceWrite} write - A `pending` or `applying` write
 * @returns {Promise<SourceWrite | null>} The settled write, or null while it
 * waits
 */
const settleOne = async (deps, write) => {
  const { services } = deps;
  let approval = null;

  if (write.approvalId) {
    approval = await services.approvals.get(write.approvalId);
  }

  const state = approval?.state ?? 'expired';

  if (write.state === 'pending' && state === 'pending') {
    return null;
  }

  if (write.state === 'pending' && state !== 'approved') {
    return services.sourceWrites.transition(write.id, {
      from: ['pending'],
      to: 'denied',
      error: `approval ${approval?.ref ?? ''} was ${state}`.replace('  ', ' '),
    });
  }

  return applying.run(write.projectId, () =>
    withWriteLease(deps, write.projectId, async signal => {
      const claimed = await services.sourceWrites.transition(write.id, {
        from: [write.state],
        to: 'applying',
        ...(write.state === 'applying'
          ? { before: deps.clock.now() - APPLYING_STALE_MS }
          : {}),
      });

      return applyOne(deps, claimed, {
        signal,
        retried: write.state === 'applying',
      });
    })
  );
};

/**
 * Settles this node's pending writes: an approved one is applied, a denied
 * or expired one is closed with the remote untouched. A write left
 * `applying` by a crash is retried once it is stale; the conflict check makes
 * applying twice safe.
 *
 * @param {SourcesDeps} deps - Services, paths, tools, git, clock and node id
 * @returns {Promise<SourceWrite[]>} The writes this call settled
 */
export const settleWrites = async deps => {
  const open = await deps.services.sourceWrites.list({
    nodeId: deps.nodeId,
    states: ['pending', 'applying'],
    limit: 100,
  });
  const settled = [];

  for (const write of open.toReversed()) {
    try {
      const done = await settleOne(deps, write);

      if (done) {
        settled.push(done);
      }
    } catch (error) {
      // E_CONFLICT: another sweep claimed it first.
      if (!hasErrorCode(error, 'E_CONFLICT')) {
        deps.log.warn(
          { err: error, writeId: write.id },
          'settling a source write failed'
        );
      }
    }
  }

  return settled;
};
