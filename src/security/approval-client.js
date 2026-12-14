import { z } from "zod";

const approvalResponse = z.object({
  ref: z.string(),
  state: z.enum(["pending", "approved", "denied", "expired", "cancelled"]),
  decidedBy: z.string().nullable().optional(),
});

/**
 * @typedef {object} ApprovalOutcome
 * @property {boolean} approved
 * @property {string | null} ref
 * @property {string} state       approval state, or `unreachable` / `error` when the round trip failed
 * @property {string | null} decidedBy
 * @property {string} [detail]
 */

/**
 * Creates an approval over REST and long-polls for the decision (`POST /api/v1/approvals?wait=`). Anything but an
 * explicit `approved` comes back as not approved: callers fail closed.
 * @param {object} options
 * @param {string} options.url        Vespiary base URL, e.g. http://127.0.0.1:7700
 * @param {string} options.token      bearer token (orchestrator or agent role)
 * @param {{ kind: string, summary: string, detail?: Record<string, unknown>, sessionId?: string,
 *   timeoutSec: number }} options.approval
 * @param {typeof fetch} [options.fetch]
 * @returns {Promise<ApprovalOutcome>}
 */
export async function requestApproval({ url, token, approval, fetch: fetchImpl = fetch }) {
  const endpoint = new URL("/api/v1/approvals", url);
  endpoint.searchParams.set("wait", String(approval.timeoutSec));
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        kind: approval.kind,
        summary: approval.summary,
        detail: approval.detail ?? {},
        ...(approval.sessionId ? { sessionId: approval.sessionId } : {}),
        timeoutSec: approval.timeoutSec,
      }),
      // The server holds the request until the decision or the approval's expiry; leave it some slack.
      signal: AbortSignal.timeout((approval.timeoutSec + 30) * 1000),
    });
  } catch (error) {
    return {
      approved: false,
      ref: null,
      state: "unreachable",
      decidedBy: null,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    return { approved: false, ref: null, state: "error", decidedBy: null, detail: `HTTP ${response.status} ${text}` };
  }
  const body = await response.json().catch(() => null);
  const parsed = approvalResponse.safeParse(body);
  if (!parsed.success) {
    return { approved: false, ref: null, state: "error", decidedBy: null, detail: "malformed approval response" };
  }
  return {
    approved: parsed.data.state === "approved",
    ref: parsed.data.ref,
    state: parsed.data.state,
    decidedBy: parsed.data.decidedBy ?? null,
  };
}
