import { hash } from 'node:crypto';
import { once } from 'node:events';
import { chmod, open } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';

import { z } from 'zod';

import { CATALOG_DECISIONS, MAX_OPEN_ASKS } from '#services/constants.mjs';

/** @import {Services} from '#services/types.d.ts' */
/** @import {Server} from '#services/catalog/hub-index.mjs' */

const call = z.strictObject({
  server: z.string(),
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).optional(),
});
/** @typedef {z.infer<typeof call>} Call */
/** @typedef {{server:Server,revision:string}} Declaration */

/** Wait less than a minute, since the agent does too.
 * @param {Services} services - Daemon services
 * @param {string} jobId - Fixed by the executor
 * @param {Record<string,unknown>&{server:string,tool:string,policy:string}} detail - The call
 * @returns {Promise<"approved" | "cancelled" | "denied" | "expired" | "pending" | "refused">} The state the approval ended in, `refused` for a yes that
 * does not count.
 */
async function askOwner(services, jobId, detail) {
  const { server, tool, policy } = detail;
  const approval = await services.approvals.create(
    {
      kind: 'mcp-server',
      jobId,
      requestedBy: jobId,
      summary: `Allow ${server}.${tool} ${policy === 'once' ? 'for this job' : 'this time'}? Review untrusted arguments.`,
      detail,
      timeoutSec: 50,
    },
    { system: true, repeatable: true }
  );
  const decided = await services.approvals.waitFor(approval.id, 50000);
  if (decided.state !== 'approved') {
    return decided.state;
  }
  // Not a no, so a `once` tool is asked about again.
  return services.approvals.answerStands(decided).ok ? 'approved' : 'refused';
}

/** Bind remembered decisions to this job and the approved declaration.
 * @param {Services} services - Daemon services
 * @param {string} jobId - Fixed by the executor
 * @param {Declaration[]} servers - Approved snapshot
 * @returns {(request: Call) => Promise<boolean>}
 * The authorization callback used by the running agent.
 */
export function toolGate(services, jobId, servers) {
  /** @type {Map<string,Promise<boolean>>} */
  const pending = new Map();
  let waiting = 0;
  /** Resolve the effective policy and audit the decision for this job.
   * @param {Call} request - Untrusted bridge input
   * @returns {Promise<boolean>}
   * True when the requested declaration may be used in this job.
   */
  const authorize = async request => {
    const entry = servers.find(s => s.server.name === request.server);
    const tool = entry?.server.tools.find(t => t.name === request.name);
    const policy =
      entry && tool ? (tool.policy ?? entry.server.policy ?? 'ask') : 'deny';
    let allowed = policy === 'allow';
    if (entry && tool && (policy === 'ask' || policy === 'once')) {
      const key = hash(
        'sha256',
        JSON.stringify([jobId, entry.revision, tool.name])
      );
      /**
       * Ask only on a cache miss.
       * @returns {Promise<boolean>}
       * The cached answer or the new approval's effective decision.
       */
      const decide = async () => {
        if (policy === 'once') {
          const saved = await services.kv.get(CATALOG_DECISIONS, key);
          if (typeof saved === 'boolean') {
            return saved;
          }
        }
        // Vespiary files these, so `approvals.create` does not count them.
        if (waiting >= MAX_OPEN_ASKS) {
          return false;
        }
        waiting += 1;
        const state = await askOwner(services, jobId, {
          server: request.server,
          tool: tool.name,
          description: tool.description,
          arguments: request.arguments ?? {},
          policy,
          revision: entry.revision,
        }).finally(() => {
          waiting -= 1;
        });
        const approved = state === 'approved';
        if (policy === 'once' && (approved || state === 'denied')) {
          await services.kv.set(CATALOG_DECISIONS, key, approved);
        }
        return approved;
      };
      allowed = await resolveDecision(pending, key, policy, decide);
    }
    await services.audit.record({
      actor: jobId,
      via: 'job',
      action: 'mcp-server.decision',
      target: request.server,
      data: { tool: request.name, policy, allowed, revision: entry?.revision },
    });
    return allowed;
  };
  return authorize;
}

/** A read-only job directory protects the socket name. Use a short Linux
 * descriptor path because job paths can exceed sockaddr_un.sun_path.
 * @param {string} root - Job catalog
 * @param {ReturnType<typeof toolGate>} gate - Daemon decision
 * @returns {Promise<() => Promise<void>>}
 * A cleanup callback that closes both the listener and its directory handle.
 */
export async function listenForTools(root, gate) {
  const listener = createServer(socket => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(55000, () => socket.destroy());
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', async chunk => {
      text += chunk;
      if (text.length > 65536) {
        socket.destroy();
      } else if (text.includes('\n')) {
        socket.pause();
        try {
          const ok = await gate(call.parse(JSON.parse(text)));
          socket.end(ok ? 'yes' : 'no');
        } catch {
          socket.destroy();
        }
      }
    });
  });
  const dir = await open(root);
  try {
    listener.listen(join(`/proc/self/fd/${dir.fd}`, 'gate'));
    listener.unref();
    await once(listener, 'listening');
    await chmod(join(root, 'gate'), 0o660);
  } catch (error) {
    listener.close();
    await dir.close();
    throw error;
  }
  return async () => {
    listener.close();
    await dir.close();
  };
}

/** @param {Map<string,Promise<boolean>>} pending - In-flight requests
 * @param {string} key - Job, revision and tool
 * @param {string} policy - Effective rule
 * @param {()=>Promise<boolean>} decide - Human approval
 * @returns {Promise<boolean>}
 * The effective decision for the declaration across concurrent requests.
 */
const resolveDecision = async (pending, key, policy, decide) => {
  if (policy !== 'once') {
    return decide();
  }
  let decision = pending.get(key);
  if (!decision) {
    decision = decide();
    pending.set(key, decision);
  }
  try {
    const result = await decision;
    return result;
  } finally {
    pending.delete(key);
  }
};
