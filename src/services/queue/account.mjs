import { z } from 'zod';

export const accountFields = {
  accountId: z.string().min(1).nullish(),
  accountFailover: z.boolean().optional(),
};

/** Update a pin under the caller's job lock, preserving it on unrelated edits.
 * @param {import('../types.d.ts').QueueDeps} deps - Queue
 * @param {import('#store/types.d.ts').Row} row - Locked job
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
