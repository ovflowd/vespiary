import { z } from 'zod';

export const accountFields = {
  accountId: z.string().min(1).nullish(),
  accountFailover: z.boolean().optional(),
};

/** Update a pin under the caller's job lock, preserving it on unrelated edits.
 * @param {import('../types.d.ts').QueueDeps} deps - Queue
 * @param {string} id - Locked job
 * @param {Record<string,unknown>} metadata - Metadata saved by the caller
 * @param {{accountId?:string|null,accountFailover?:boolean}} patch - Override
 */
export async function changeAccount(deps, id, metadata, patch) {
  if (patch.accountId === undefined) {
    return;
  }
  metadata.accountFailover = Boolean(patch.accountId && patch.accountFailover);
  await deps.store.run('UPDATE jobs SET account_id=? WHERE id=?', [
    patch.accountId,
    id,
  ]);
}
