import { z } from 'zod';

import { APPROVAL_WAIT_SLACK_SEC } from './constants.mjs';

/** @import { ApprovalOutcome, ApprovalRequest } from './types.d.ts' */

const approvalResponse = z.object({
  ref: z.string(),
  state: z.enum(['pending', 'approved', 'denied', 'expired', 'cancelled']),
  decidedBy: z.string().nullable().optional(),
});

/**
 * An outcome for a round trip that produced no decision.
 *
 * @param {'unreachable' | 'error'} state - Why there is no decision
 * @param {string} detail - What went wrong
 * @returns {ApprovalOutcome} A not-approved outcome
 */
const failed = (state, detail) => ({
  approved: false,
  ref: null,
  state,
  decidedBy: null,
  detail,
});

/**
 * Posts the approval and holds the request until it is decided.
 *
 * @param {object} options - Where and what to post
 * @param {string} options.url - Vespiary base URL
 * @param {string} options.token - Bearer token
 * @param {ApprovalRequest} options.approval - The approval to create
 * @param {typeof fetch} options.fetch - The fetch implementation
 * @returns {Promise<Response>} The server's response
 */
const postApproval = ({ url, token, approval, fetch: fetchImpl }) => {
  const endpoint = new URL(`${url.replace(/\/+$/, '')}/api/v1/approvals`);
  endpoint.searchParams.set('wait', String(approval.timeoutSec));

  return fetchImpl(endpoint, {
    redirect: 'error',
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      kind: approval.kind,
      summary: approval.summary,
      detail: approval.detail ?? {},
      ...(approval.sessionId ? { sessionId: approval.sessionId } : {}),
      timeoutSec: approval.timeoutSec,
    }),
    signal: AbortSignal.timeout(
      (approval.timeoutSec + APPROVAL_WAIT_SLACK_SEC) * 1000
    ),
  });
};

/**
 * Reads the outcome from a response, failing closed on anything unexpected.
 *
 * @param {Response} response - The server's response
 * @returns {Promise<ApprovalOutcome>} The decision
 */
const readOutcome = async response => {
  if (!response.ok) {
    const text = await response.text().catch(() => '');

    return failed('error', `HTTP ${response.status} ${text}`);
  }

  const body = await response.json().catch(() => null);
  const parsed = approvalResponse.safeParse(body);
  if (!parsed.success) {
    return failed('error', 'malformed approval response');
  }

  return {
    approved: parsed.data.state === 'approved',
    ref: parsed.data.ref,
    state: parsed.data.state,
    decidedBy: parsed.data.decidedBy ?? null,
  };
};

/**
 * Creates an approval over REST and long-polls for the decision (`POST
 * /api/v1/approvals?wait=`). Anything but an explicit `approved` comes back as
 * not approved: callers fail closed.
 *
 * @param {object} options - Where to ask and what
 * @param {string} options.url - Vespiary base URL, e.g. http://127.0.0.1:7700
 * @param {string} options.token - Bearer token (orchestrator or agent role)
 * @param {ApprovalRequest} options.approval - The approval to create
 * @param {typeof fetch} [options.fetch] - The fetch implementation, for tests
 * @returns {Promise<ApprovalOutcome>} The decision, or why there is none
 */
export const requestApproval = async ({
  url,
  token,
  approval,
  fetch: fetchImpl = fetch,
}) => {
  let response;
  try {
    response = await postApproval({ url, token, approval, fetch: fetchImpl });
  } catch (error) {
    return failed(
      'unreachable',
      error instanceof Error ? error.message : String(error)
    );
  }

  return readOutcome(response);
};
