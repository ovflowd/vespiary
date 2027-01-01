import { addOwner } from '#test/services.mjs';

import { control } from '../control.mjs';
import { processProject } from '../processor.mjs';
import { readLane, saveLane } from '../state.mjs';
import { entriesOf, lab, settle, submitAll } from './queue-lab.mjs';
import { workers } from './repair-lab.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Entry } from '../types.d.ts' */
/** @import { Lab } from './queue-lab.mjs' */

/** @typedef {Lab & {
 *  ids: Record<string,string>,
 *  entry: (name?:string) => Promise<Entry>,
 *  approve: (name?:string, actor?:string) => Promise<void>,
 *  passes: (count?:number) => Promise<void>,
 *  asked: (...names:string[]) => Promise<void>,
 *  lands: (...names:string[]) => Promise<void>,
 *  jobsFor: (name:string) => Promise<string[]>,
 *  move: (name:string, content?:string) => Promise<string>,
 *  pending: () => Promise<{id:string,ref:string}[]>,
 * }} Queued */

/** @typedef {{
 *  files?: Record<string,Record<string,string>>,
 *  seed?: Record<string,string>,
 * }} Content Other content of the work, and what the target holds before */

/** @typedef {(t:TestServices, repo:Queued)=>Promise<unknown>} Stop */

export const ADA = 'person:ada';

export const BEA = 'person:bea';

export const OPERATOR = 'person:operator';

export const checks = [['npm', 'test']];

/** Reviewed work whose landing a person has to approve.
 * @param {TestServices} t - Services
 * @param {string[]} [names] - One entry each
 * @param {object} [policy] - Queue settings
 * @param {Content} [other] - More content
 * @returns {Promise<Queued>} The queue and helpers for its entries */
export const queued = async (t, names = ['one'], policy = {}, other = {}) => {
  const { files = {}, seed } = /** @type {Content} */ (other);
  const repo = await lab(t, {
    approvalMode: 'per-entry',
    checks,
    batchWaitSeconds: 0,
    ...policy,
  });
  // The lab gives a standing approval of its own.
  await control(repo.ctx, { action: 'revoke', id: repo.p.id }, OPERATOR, true);
  if (seed) {
    await repo.work('switch', '-qC', 'seed', 'origin/main');
    await repo.commit('seed', seed);
    await repo.publish('HEAD');
  }
  const ids = await submitAll(repo, names, files);

  /** @param {string} [name] - Which entry
   * @returns {Promise<Entry>} It */
  const entry = async (name = 'one') => {
    const entries = await entriesOf(repo);
    return /** @type {Entry} */ (entries.get(ids[name]));
  };
  /** @param {string} [name] - Which entry
   * @param {string} [actor] - Who presses the button */
  const approve = async (name = 'one', actor = OPERATOR) => {
    const { id, base: expected, candidate } = await entry(name);
    const input = /** @type {const} */ ({ action: 'approve', id });
    // The operator of the lab has no passkey.
    const passkey =
      actor === OPERATOR ? undefined : `key-${actor.slice('person:'.length)}`;
    await control(
      repo.ctx,
      { ...input, expected, candidate, passkey },
      actor,
      true
    );
  };
  /** @param {number} [count] - Leader passes and their workers */
  const passes = async (count = 8) => {
    for (let i = 0; i < count; i++) {
      await processProject(repo.ctx, repo.p);
      await repo.serve();
    }
  };
  /** @param {...string} waited - Names that must wait for a person
   * @returns {Promise<void>} Once their requests are filed */
  const asked = (...waited) =>
    settle(repo, async () => {
      for (const name of waited) {
        const { state, decisionRef } = await entry(name);
        if (state !== 'needs decision' || !decisionRef) {
          return false;
        }
      }
      return true;
    });
  /** @param {...string} landing - Entries that must land
   * @returns {Promise<void>} Once they did */
  const lands = (...landing) =>
    settle(repo, async () => {
      for (const name of landing) {
        const { state } = await entry(name);
        if (state !== 'landed') {
          return false;
        }
      }
      return true;
    });
  /** @param {string} name - Entry
   * @returns {Promise<string[]>} Jobs the queue started for it */
  const jobsFor = async name => {
    const all = await workers(repo);
    return all.filter(job => job.parentId === ids[name]).map(job => job.id);
  };
  /** Somebody else puts a commit on the target.
   * @param {string} name - Subject and file
   * @param {string} [content] - Of that file
   * @returns {Promise<string>} The new tip */
  const move = async (name, content = `${name}\n`) => {
    await repo.work('fetch', '-q', 'origin');
    await repo.work('switch', '-qC', 'moved', 'origin/main');
    const tip = await repo.commit(name, { [name]: content });
    await repo.publish('HEAD');
    return tip;
  };
  const pending = () => t.services.approvals.pending();

  return {
    ...repo,
    ids,
    entry,
    approve,
    passes,
    asked,
    lands,
    jobsFor,
    move,
    pending,
  };
};

/** Two owners with a passkey, both of whom a landing needs.
 * @param {TestServices} t - Services */
export const twoOwners = async t => {
  for (const id of ['ada', 'bea']) {
    await addOwner(t, id);
    await t.services.webSessions.addCredential({
      id: `key-${id}`,
      userLabel: 'Laptop',
      personId: id,
      publicKey: Buffer.from('key'),
    });
  }
  await t.services.settings.update(
    'landing',
    { minApprovals: 2 },
    { confirmLoosening: async () => {} }
  );
};

/** @param {TestServices} t - Services
 * @param {number} minApprovals - How many a landing needs now
 * @returns {Promise<unknown>} The stored rule */
export const needs = (t, minApprovals) =>
  t.services.settings.update(
    'landing',
    { minApprovals },
    { confirmLoosening: async () => {} }
  );

/** Turn down the landing of a job, as an answer to a request does.
 * @param {TestServices} t - Services
 * @param {Queued} repo - Its work
 * @param {string} by - Who
 * @returns {Promise<void>} Once the answer is stored */
export const turnDown = async (t, repo, by) => {
  const { key } = await readLane(repo.ctx, repo.p);
  const detail = { queue: key, landing: { base: 'main' }, options: 5 };
  const jobId = repo.ids.one;
  const request = await t.services.approvals.create(
    {
      kind: 'land',
      summary: 'Land it',
      requestedBy: 'merge-queue',
      jobId,
      detail,
    },
    { system: true }
  );
  await t.services.approvals.decide(request.id, {
    approve: false,
    by,
    via: 'web',
    roles: ['owner'],
    personId: by.slice('person:'.length),
  });
};

/** @param {Queued} repo - Its approved work
 * @returns {Promise<void>} Once it was rebuilt and only waits for its push */
export const untilRebuilt = repo =>
  settle(repo, async () => {
    const { ready } = await repo.entry();
    return Boolean(ready);
  });

/** @param {Queued} repo - Its work
 * @param {(e:Entry)=>void} change - What an earlier release had stored */
export const rewrite = async (repo, change) => {
  const lane = await readLane(repo.ctx, repo.p);
  const next = structuredClone(lane);
  change(next.entries[0]);
  await saveLane(repo.ctx, lane, next);
};
