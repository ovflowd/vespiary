import { z } from 'zod';

import { assertSeesDm } from '#api/auth/scope/visibility.mjs';
import { cutText, truncate } from '#core/text.mjs';
import { clarify } from '#orchestrator/decisions.mjs';
import { assertRequestClaim } from '#orchestrator/request-claim.mjs';
import { replyProjectSchema, requestTextSchema } from '#services/requests.mjs';

import { audit } from './audit.mjs';
import { defineTool } from './definition.mjs';
import { requestId } from './input-schemas.mjs';
import { result } from './result.mjs';

/** @import { ToolResult } from '../types.d.ts' */
/** @import { ToolCall } from '../types.d.ts' */

/**
 * @param {ToolCall} call - Authenticated caller
 * @returns
 * {{ agentOnly: boolean; by: string; principal?: string; personId?: string | null; }}
 * The actor, any audit principal, the person a token acts as, and whether the
 * caller has agent-only access.
 */
export const requestActor = call => ({
  ...call.actor,
  personId: call.auth.personId,
  agentOnly: call.auth.role !== 'admin',
});

/**
 * Record and audit a regular reply after the caller has checked its claim.
 * @param {ToolCall} call - Authenticated caller
 * @param {z.output<typeof replyInput>} args - Validated reply and close option
 * @returns {Promise<ToolResult>} The tool response for the recorded reply.
 */
export const replyToRequest = async (call, args) => {
  const reply = await call.services.requests.reply(args.id, args.text, {
    ...requestActor(call),
    close: args.close,
    projectId: args.project_id,
  });
  await audit(call, 'request.reply', args.id, { close: args.close });

  return result(`Replied to ${args.id}${args.close ? ' and closed it' : ''}.`, {
    reply,
    closed: args.close,
  });
};

const replyInput = z.strictObject({
  id: requestId,
  text: requestTextSchema,
  project_id: replyProjectSchema.describe(
    'The project ID for a reply containing project details'
  ),
  close: z.boolean().default(false),
});

export const requestReply = defineTool({
  name: 'request_reply',
  title: 'Answer a request',
  description:
    'Answer an open request within one wake. Set project_id for project details in chat replies so delivery checks the sender’s current access. ' +
    'Use close=true to close the thread too. Use decision_request if a human must choose.',
  access: 'steer',
  input: replyInput,
  annotations: { destructiveHint: false, openWorldHint: true },
  /** Answer the request.
   * @param {z.output<typeof replyInput>} args - Validated input
   * @param {ToolCall} call - Authenticated caller
   * @returns {Promise<ToolResult>} The reply outcome, including a close result when requested.
   */
  async run(args, call) {
    await assertSeesDm(call.services, call.auth, args.id);
    await assertRequestClaim(call.services, call.ctx.clock, call.auth, args.id);

    return replyToRequest(call, args);
  },
});

export const requestEscalate = defineTool({
  name: 'request_escalate',
  title: 'Hand off a request to a human',
  description:
    'Hand an open request to a person who has to answer it in words. It stays a request and comes back to you with their reply. ' +
    'The person who asked can read the reason. ' +
    'For a choice that changes something, use decision_request with work_ref. A private chat becomes an approval, since nobody else may read it.',
  access: 'orchestrator',
  input: z.strictObject({ id: requestId, reason: requestTextSchema.max(2000) }),
  annotations: { destructiveHint: false, openWorldHint: false },
  /** Hand the request to an owner.
   * @param {{ id: string; reason: string }} args - Validated input
   * @param {ToolCall} call - Authenticated caller
   * @returns {Promise<ToolResult>} The outcome of handing off the request.
   */
  async run(args, call) {
    await assertSeesDm(call.services, call.auth, args.id);
    await assertRequestClaim(call.services, call.ctx.clock, call.auth, args.id);
    const request = await call.services.requests.get(args.id);
    if (request.chatKind === 'dm') {
      return fileRequestDecision(call, args.id, args.reason);
    }
    await call.services.requests.handOff(args.id, args.reason, call.actor);
    await audit(call, 'request.escalate', args.id);
    return result(`Request ${args.id} is waiting for a person.`, {
      waitingOn: 'human',
    });
  },
});

/** @param {ToolCall} call - Authenticated caller
 * @param {string} id - Open thread
 * @param {string} text - Reason for the owner
 * @returns {Promise<ToolResult>} The decision outcome for the open thread.
 */
const fileRequestDecision = async (call, id, text) => {
  const request = await call.services.requests.get(id);
  const approval = await call.services.approvals.createDecision(
    {
      ...clarify(cutText(text, 12_000), request.chatKind === 'dm'),
      title: truncate(request.title, 200),
      work_ref: id,
    },
    { by: call.auth.actor }
  );
  await audit(call, 'request.escalate', id, { ref: approval.ref });
  if (approval.dismissed) {
    return result(
      `Decision ${approval.ref} was dismissed: do not ask it again.`,
      { approval }
    );
  }
  return result(`Decision ${approval.ref} is waiting in Approvals.`, {
    approval,
    waitingOn: 'human',
  });
};
