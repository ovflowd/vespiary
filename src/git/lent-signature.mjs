import { hash, timingSafeEqual } from 'node:crypto';

import { nodeOwner } from '#cluster/binding.mjs';
import { forbidden, isVespiaryError } from '#core/errors.mjs';
import { cutText } from '#core/text.mjs';
import { keyBlob, sshsigKey } from '#executor/git-access/signer-key.mjs';
import { requestSignature } from '#security/signer.mjs';

import { parseCommit, signedCommitId } from './commit-payload.mjs';
import { difference, plannedCommit, refusal } from './lent-commit.mjs';
import { LENDING, REFUSED } from './queue/candidate-jobs.mjs';
import { readLane } from './queue/state.mjs';

/** @import { Job, Project, Services } from '#services/types.d.ts' */
/** @import { Lending } from './queue/types.d.ts' */
/** @import { GitProfileRecord } from './types.d.ts' */

/**
 * @typedef {object} LendRequest
 * @property {Job} job - A running candidate job of the merge queue
 * @property {Project} project - Its project
 * @property {GitProfileRecord} profile - Signs through this node's signer
 * @property {string} [leaseToken] - Proves the lease of the node with the job
 * @property {Buffer} data - What Git asks to sign
 * @property {number} now - The current time
 */

/** @typedef {Pick<Services, 'kv' | 'queue' | 'settings' | 'tokens'>} LendServices */

/**
 * @param {string} given - What the request sent
 * @param {string} held - The token of the lease
 * @returns {boolean} Whether they are the same
 */
const sameToken = (given, held) => {
  const [a, b] = [given, held].map(token => hash('sha256', token, 'buffer'));

  return timingSafeEqual(a, b);
};

/**
 * Only the node that holds the job right now gets a signature for it, and
 * only while that node may still talk to the cluster. The job's own token
 * says nothing about either: it outlives the lease and the node's access.
 *
 * @param {LendServices} services - The queue and the tokens
 * @param {LendRequest} request - The job and the token the request sent
 * @returns {Promise<void>}
 */
const assertLease = async (services, { job, leaseToken, now }) => {
  const nodeId = job.leaseNode ?? '';
  const held = await services.queue.leasedBy(nodeId);
  const lease = held.find(row => row.id === job.id);
  const runs = lease && (lease.leaseExpiresAt ?? Infinity) > now;
  if (!leaseToken || !runs || !sameToken(leaseToken, lease.leaseToken)) {
    throw forbidden(`job ${job.id} is not leased with this token`);
  }

  const access = await nodeOwner(services, { nodeId, tokenId: null, now });
  if (!access) {
    throw forbidden(`the node with job ${job.id} has no access to the cluster`);
  }
};

/**
 * The entry a candidate is for must still wait for exactly this job.
 *
 * @param {LendServices} services - The queue's storage
 * @param {LendRequest} request - The job and its project
 * @param {Lending} lending - What the queue recorded for the job
 * @returns {Promise<void>}
 */
const assertQueued = async (services, { job, project }, lending) => {
  const lane = await readLane({ services }, project, lending.target);
  const worker = await services.kv.get('merge.train', lending.train);
  const entry = lane.entries.find(item => item.id === lending.entry);
  // The job is queued just before its entry is stored as 'rebasing'.
  const waits = ['waiting', 'rebasing'].includes(entry?.state ?? '');
  if (!waits || worker !== job.id) {
    throw forbidden(`the merge queue no longer waits for job ${job.id}`);
  }
};

/**
 * Takes the next planned commit of the job, so that no other request gets a
 * signature for it. A later commit of a rebase goes on the commit that the
 * signature before it made, so it has to wait for that one.
 *
 * @param {LendServices} services - The queue's storage
 * @param {LendRequest} request - The job and the payload
 * @param {Lending} lending - What the queue recorded for the job
 * @returns {Promise<Lending>} The record with this commit taken
 */
const reserve = async (services, request, lending) => {
  const { job, profile, data } = request;
  const expected = lending.commits[lending.next];
  if (!expected) {
    throw forbidden(`every commit of job ${job.id} has its signature`);
  }

  if (lending.next > 0 && !lending.below) {
    throw forbidden(
      `the commit below this one of job ${job.id} has no signature that this node recorded`
    );
  }

  const parents = lending.next > 0 ? [String(lending.below)] : lending.first;
  const planned = await plannedCommit(services, request, {
    ...expected,
    parents,
    title: lending.title,
  });
  const differs = difference(parseCommit(data), planned, profile);
  if (differs) {
    throw forbidden(refusal(differs, job.id));
  }

  const { below: _below, ...rest } = lending;
  const taken = { ...rest, next: lending.next + 1 };
  const won = await services.kv.compareAndSet(LENDING, job.id, lending, taken);
  if (!won) {
    throw forbidden(`this commit of job ${job.id} has its signature`);
  }

  return taken;
};

/**
 * Checks the request against the queue as it is now and takes the commit, all
 * in one step of the store: the lease, the entry and the record cannot change
 * between the checks and the reservation.
 *
 * @param {LendServices} services - The queue and its storage
 * @param {LendRequest} request - The job, the lease and the payload
 * @returns {Promise<Lending>} The record with this commit taken
 */
const admit = (services, request) =>
  services.kv.transaction(async () => {
    const { job } = request;
    await assertLease(services, request);
    /** @type {Lending | undefined} */
    const lending = await services.kv.get(LENDING, job.id);
    if (!lending) {
      throw forbidden(
        `the merge queue prepared no commit for job ${job.id}: its candidate is built on the node with the key`
      );
    }

    await assertQueued(services, request, lending);
    const taken = await reserve(services, request, lending);

    return taken;
  });

/**
 * Records the commit a signature made, before the signature leaves this node.
 * The job may have ended, lost its lease or left the queue while the signer
 * worked: then nobody gets the signature.
 *
 * @param {LendServices} services - The queue and its storage
 * @param {LendRequest} request - The job and the lease
 * @param {{ taken: Lending, commit: string }} signed - The record as this
 * request left it, and the signed commit
 * @returns {Promise<void>}
 */
const keep = (services, request, { taken, commit }) =>
  services.kv.transaction(async () => {
    const { id } = request.job;
    await assertLease(services, request);
    await assertQueued(services, request, taken);
    const next = { ...taken, below: commit };
    const kept = await services.kv.compareAndSet(LENDING, id, taken, next);
    if (!kept) {
      throw forbidden(`the record of job ${id} changed under its commit`);
    }
  });

/**
 * Remembers why a node got no signature, so that the queue builds the
 * candidate on this node instead. It is kept apart from the record of the
 * commits, which only a signature changes.
 *
 * @param {LendServices} services - The queue's storage
 * @param {Job} job - The job
 * @param {unknown} error - Why
 * @returns {Promise<void>}
 */
const noteRefusal = async (services, job, error) => {
  if (!job.nodeAffinity) {
    const why = isVespiaryError(error) ? error.message : 'the signing failed';
    await services.kv.set(REFUSED, job.id, cutText(why, 300));
  }
};

/**
 * Signs one commit of a merge queue candidate that another node builds, with
 * the signer of this node. It signs only a commit the queue planned itself,
 * once, for the node that holds the job, while the queue waits for it.
 *
 * @param {LendServices} services - The queue and its storage
 * @param {LendRequest} request - The job, the lease and the payload
 * @returns {Promise<{ signature: string, commit: string }>} The armored
 * signature and the commit it makes
 */
export const lendSignature = async (services, request) => {
  const { job, profile, data } = request;
  try {
    const taken = await admit(services, request);
    const { signing } = await services.settings.get('executor');
    const socket = profile.signerSocket ?? signing.socket;
    const signature = await requestSignature(socket, data);
    if (sshsigKey(signature) !== keyBlob(profile.publicKey)) {
      throw forbidden(
        `the primary's signer holds another key than the git profile ${profile.name}. Install the profile's key in it`
      );
    }

    const commit = signedCommitId(data, signature.toString());
    await keep(services, request, { taken, commit });

    return { signature: signature.toString(), commit };
  } catch (error) {
    // Also for a node that proves no lease, as one from before 0.3.0-rc.8.
    await noteRefusal(services, job, error);
    throw error;
  }
};
