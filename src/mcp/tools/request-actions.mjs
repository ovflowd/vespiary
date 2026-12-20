import { z } from 'zod';

import { conflict } from '#core/errors.mjs';
import { CLAIM_PREFIX } from '#orchestrator/constants.mjs';
import { orchestratorOfScope } from '#orchestrator/instances.mjs';
import { requestTextSchema } from '#services/requests.mjs';

import { audit, defineTool, result } from './shared.mjs';

/** @import { ToolCall } from '../types.d.ts' */

const idSchema = z.string().min(1).max(100);

/** Respect another orchestrator's current claim on the request.
 * @param {ToolCall} call - Authenticated caller
 * @param {string} id - Request
 */
export const assertRequestClaim = async (call, id) => {
  const self = orchestratorOfScope(call.auth.scope);
  if (!self) {
    return;
  }
  const claim = await call.services.leases.get(`${CLAIM_PREFIX}request:${id}`);
  if (
    claim &&
    claim.expiresAt > call.ctx.clock.now() &&
    claim.holder !== self
  ) {
    throw conflict(
      `request ${id} is handled by orchestrator ${claim.holder}; leave it to them`
    );
  }
};

/** @param {ToolCall} call - Authenticated caller */
export const requestActor = call => ({
  ...call.actor,
  agentOnly: call.auth.role !== 'admin',
});

export const requestReply = defineTool({
  name: 'request_reply',
  title: 'Answer a request',
  description:
    'Answer an open request within one wake. The reply returns to its sender. Use close=true to close the thread too.',
  access: 'steer',
  input: z.strictObject({
    id: idSchema,
    text: requestTextSchema,
    close: z.boolean().default(false),
  }),
  annotations: { destructiveHint: false, openWorldHint: true },
  /** Answer the request.
   * @param args - Validated input
   * @param call - Authenticated caller
   */
  async run(args, call) {
    await assertRequestClaim(call, args.id);
    const reply = await call.services.requests.reply(args.id, args.text, {
      ...requestActor(call),
      close: args.close,
    });
    await audit(call, 'request.reply', args.id, { close: args.close });
    return result(
      `Replied to ${args.id}${args.close ? ' and closed it' : ''}.`,
      {
        reply,
        closed: args.close,
      }
    );
  },
});

export const requestEscalate = defineTool({
  name: 'request_escalate',
  title: 'Hand off a request to a human',
  description:
    'Move a request from the orchestrator queue to the human queue. Explain why a human must answer. This does not grant approval or send a reply.',
  access: 'orchestrator',
  input: z.strictObject({ id: idSchema, reason: requestTextSchema.max(2000) }),
  annotations: { destructiveHint: false, openWorldHint: false },
  /** Hand the request to an owner.
   * @param args - Validated input
   * @param call - Authenticated caller
   */
  async run(args, call) {
    await assertRequestClaim(call, args.id);
    await call.services.requests.handOff(args.id, args.reason, call.actor);
    await audit(call, 'request.escalate', args.id);
    return result(`${args.id} is waiting for a human.`, { waitingOn: 'human' });
  },
});
