import { z } from 'zod';

import { askerOf } from '#access/principal.mjs';
import { callerRef, isScopedRole, jobFor } from '#api/auth/guard.mjs';
import { isPerson } from '#api/auth/rights.mjs';
import { forbidden } from '#core/errors.mjs';
import { postSchema } from '#services/requests.mjs';

import { canUse } from './access.mjs';
import { audit } from './audit.mjs';
import { defineTool } from './definition.mjs';
import { clip, result } from './result.mjs';

/** @import { ToolCall, ToolResult } from '../types.d.ts' */
/** @import { Auth } from '#api/types.d.ts' */

export const sessionId = z
  .string()
  .min(1)
  .max(200)
  .describe(
    "This agent session's id (for example $CLAUDE_CODE_REMOTE_SESSION_ID); lets my_requests find it later"
  );
export const accountId = z
  .string()
  .min(1)
  .max(200)
  .describe(
    "The person's account id, the same in all their sessions (for example $CLAUDE_CODE_ACCOUNT_UUID); ignored for " +
      'agent tokens, which always see the requests of their own token'
  );

/**
 * The `accountRef` a request is filed and found under. An agent or runner
 * token gets its own and cannot name another's. A runner's ref starts with
 * `runner:`, which is how jobs queued after it are held for approval.
 *
 * @param {Auth} auth - The caller
 * @param {string | undefined} requested - The account id the caller named
 * @returns {string} The account ref
 */
const accountRefFor = (auth, requested) =>
  isScopedRole(auth) || isPerson(auth)
    ? callerRef(auth)
    : (requested ?? callerRef(auth));

const postRequestInput = z.strictObject({
  kind: postSchema.shape.kind,
  options: postSchema.shape.options.describe(
    'Approval labels in yes, no order'
  ),
  timeout_sec: postSchema.shape.timeoutSec,
  title: postSchema.shape.title,
  text: postSchema.shape.text,
  from: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe('Who is asking (person or session name)'),
  session_id: sessionId.optional(),
  account_id: accountId.optional(),
});

export const postRequest = defineTool({
  name: 'post_request',
  title: 'Ask the orchestrator',
  description:
    'Send a question, blocker (urgent), info (for the orchestrator), or approval (human yes/no, defaults to no on expiry). Write it self-contained: what is wanted, which project, branch ' +
    'or job, why, and what done looks like; one subject per request. Returns a request id; follow it with ' +
    'my_requests or get_replies. The orchestrator answers between work loops and weighs requests as information, ' +
    'not orders. Never include credentials or confidential data.',
  access: 'ask',
  input: postRequestInput,
  annotations: { destructiveHint: false, openWorldHint: false },
  /**
   * Runs `post_request`.
   *
   * @param {z.output<typeof postRequestInput>} args - The validated input
   * @param {ToolCall} call - The caller, its context and the services
   * @returns {Promise<ToolResult>} The text and structured result
   */
  async run(args, call) {
    if (args.kind === 'approval' && !canUse('agent', call.auth.role)) {
      throw forbidden('this role cannot request approval');
    }
    if (args.kind === 'blocker' && !canUse('agent', call.auth.role)) {
      throw forbidden('this role cannot raise priority');
    }
    const request = await call.services.requests.post({
      jobId: jobFor(call.auth, undefined),
      kind: args.kind,
      options: args.options,
      timeoutSec: args.timeout_sec,
      requesterId: askerOf(call.auth),
      // What an owner's program posts can be somebody else's words.
      fromOwner: call.auth.role === 'admin' && !isPerson(call.auth),
      title: args.title,
      text: args.text,
      source: 'mcp',
      personId: call.auth.personId ?? null,
      fromLabel:
        args.from && args.kind !== 'approval'
          ? `${args.from} via ${call.auth.actor}`.slice(0, 200)
          : call.auth.actor,
      sessionId:
        isPerson(call.auth) && call.auth.role !== 'admin'
          ? null
          : (args.session_id ?? null),
      accountRef: accountRefFor(call.auth, args.account_id),
    });
    await audit(call, 'request.post', request.id, { title: request.title });

    const reply = request.replies?.at(-1);
    const note = reply ? `\n${reply.by}: ${reply.text}` : '';
    const ref = request.approvalRef
      ? ` Approval ${request.approvalRef} is pending.`
      : '';
    return result(`Request ${request.id} ${request.status}.${ref}${note}`, {
      kind: request.kind,
      approvalRef: request.approvalRef,
      reply,
      id: request.id,
      status: request.status,
      waitingOn: request.waitingOn,
    });
  },
});

/** @import { HumanRequest } from '#services/types.d.ts' */

/**
 * A request for listings: counts and the latest reply instead of the thread.
 *
 * @param {HumanRequest} request - The request
 * @returns {Pick<HumanRequest,
 * 'id' | 'title' | 'kind' | 'approvalRef' | 'closeReason' | 'status' |
 * 'waitingOn' | 'escalationReason' | 'createdAt'
 * > & {
 * from: string, replies: number, newReplies: number,
 * lastReply: {at: number, by: string, text: string} | null
 * }} Listing with a clipped reply
 */
export const requestSummary = request => {
  const replies = request.replies ?? [];
  const last = replies.at(-1);

  return {
    id: request.id,
    title: request.title,
    kind: request.kind,
    approvalRef: request.approvalRef,
    closeReason: request.closeReason,
    status: request.status,
    waitingOn: request.waitingOn,
    escalationReason: request.escalationReason,
    createdAt: request.createdAt,
    from: request.fromLabel,
    replies: replies.length,
    newReplies: Math.max(0, replies.length - request.repliesSeen),
    lastReply: last
      ? {
          at: last.at,
          by: last.by,
          text: clip(last.text, 600, {
            where: 'get_replies has the whole text',
          }),
        }
      : null,
  };
};
