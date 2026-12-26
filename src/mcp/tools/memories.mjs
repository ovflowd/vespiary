import { memoryCommand } from '#api/routes/memories.mjs';
import { memoryInput } from '#services/memories.mjs';

import { defineTool } from './definition.mjs';
import { result } from './result.mjs';

/** @import { ToolResult } from '../types.d.ts' */
/** @import { output } from 'zod' */

const commands = /** @type {const} */ ([
  [
    'search',
    'list',
    'Search active untrusted reference data and your pending proposals.',
    memoryInput.pick({
      scope: true,
      projectId: true,
      search: true,
      tags: true,
      limit: true,
      offset: true,
    }),
  ],
  [
    'add',
    'create',
    'Suggest one lasting fact or convention for later jobs that no note has yet: look with memory_search first. A person reviews it before it is used. A job can leave out projectId for its own project. Never include credentials, logs or personal details.',
    memoryInput
      .pick({
        scope: true,
        projectId: true,
        title: true,
        body: true,
        tags: true,
        expiresAt: true,
      })
      .required({ scope: true, title: true, body: true }),
  ],
  [
    'update',
    'update',
    'Edit your own pending memory proposal.',
    memoryInput
      .pick({ id: true, title: true, body: true, tags: true, expiresAt: true })
      .required({ id: true }),
  ],
  [
    'forget',
    'delete',
    'Withdraw your own pending memory proposal.',
    memoryInput.pick({ id: true }).required(),
  ],
]);
export const memoryTools = commands.map(([name, action, description, input]) =>
  defineTool({
    name: `memory_${name}`,
    title: `Memory ${name}`,
    description,
    access: name === 'search' ? 'worker' : 'agent',
    input,
    annotations: {
      destructiveHint: name === 'forget',
      openWorldHint: false,
      readOnlyHint: name === 'search',
    },
    /**
     * Dispatch through the same memory policy as REST.
     * @param {output<typeof input>} args - Validated input
     * @param {ToolCall} call - Authenticated caller
     * @returns {Promise<ToolResult>} The memory operation result visible to the caller.
     */
    async run(args, call) {
      const data = await memoryCommand(
        call.services,
        call.auth,
        { ...args, action },
        true
      );
      return result(JSON.stringify(data), data);
    },
  })
);

/** @import {ToolCall} from '../types.d.ts' */
/** @import {HumanRequest} from '#services/types.d.ts' */
/** Keep private reference text out of stored requests and general listings.
 * @param {ToolCall} call - Authenticated caller
 * @param {HumanRequest[]} shown - Visible requests
 * @returns
 * {Promise<Map<string, Awaited<ReturnType<ToolCall['services']['memories']['chat']>>>>}
 * Private chat context keyed by open request ID.
 */
export const chatContexts = async (call, shown) => {
  const contexts = new Map();
  if (call.auth.role !== 'orchestrator') {
    return contexts;
  }

  const trusted = await call.services.memories.assigned(call.auth.tokenId);
  if (!trusted) {
    return contexts;
  }

  for (const request of shown) {
    if (
      request.status === 'open' &&
      request.source === 'chat' &&
      request.chatKind === 'dm' &&
      request.personId
    ) {
      const context = await call.services.memories.chat(
        request.personId,
        request.text
      );
      contexts.set(request.id, context);
    }
  }

  return contexts;
};
