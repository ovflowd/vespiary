import { z } from 'zod';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { QueueDeps } from '../types.d.ts' */

export const accountFields = {
  accountId: z.string().min(1).nullish(),
  accountFailover: z.boolean().optional(),
};

/** Resolve the provider and account defaults consistently before enqueueing.
 * @param {Settings['swarm']} swarm - Instance defaults
 * @param {{kind?:string, provider?:string, accountId?:string|null, accountFailover?:boolean}} target - Requested routing
 * @returns {{provider:string, accountId?:string|null, accountFailover?:boolean}} Effective routing */
export function accountTarget(swarm, target) {
  const defaults = target.kind === 'review' ? swarm.review : swarm;
  const preferred = defaults.provider ?? swarm.provider;
  const { provider = preferred, accountId, accountFailover } = target;
  if (accountId === undefined && provider === preferred) {
    return {
      provider,
      accountId: defaults.account,
      accountFailover: accountFailover ?? defaults.accountFailover,
    };
  }
  return { provider, accountId, accountFailover };
}

/** Update a pin under the caller's job lock, preserving it on unrelated edits.
 * @param {QueueDeps} deps - Queue
 * @param {Row} row - Locked job
 * @param {Record<string,unknown>} metadata - Metadata saved by the caller
 * @param {{accountId?:string|null,accountFailover?:boolean}} patch - Override
 */
export async function changeAccount(deps, row, metadata, patch) {
  if (patch.accountId === undefined) {
    if (patch.accountFailover !== undefined) {
      metadata.accountFailover = Boolean(
        row.account_id && patch.accountFailover
      );
    }
    return;
  }
  metadata.accountFailover = Boolean(patch.accountId && patch.accountFailover);
  await deps.store.run('UPDATE jobs SET account_id=? WHERE id=?', [
    patch.accountId,
    row.id,
  ]);
}
