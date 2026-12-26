import assert from 'node:assert/strict';

import { memoryCommand } from '#api/routes/memories.mjs';

/** @import {TestServices} from './types.d.ts' */

/** Accept a suggestion as a person does: read it, then approve that text.
 * @param {TestServices['services']} services - Services
 * @param {Parameters<typeof memoryCommand>[1]} caller - Reviewer
 * @param {string} id - Suggested memory
 * @param {Record<string,unknown>} [edit] - Changes made while accepting
 * @returns {ReturnType<typeof memoryCommand>}
 */
export const approveMemory = async (services, caller, id, edit = {}) => {
  const found = await memoryCommand(services, caller, { action: 'list', id });
  assert.ok('total' in found && found.items[0], 'the reviewer sees it');
  const [{ revision }] = found.items;
  return memoryCommand(services, caller, {
    ...edit,
    action: 'approve',
    id,
    revision,
  });
};
