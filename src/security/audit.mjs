import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

import { z } from 'zod';

import { cutText } from '#core/text.mjs';

import { describeCall } from './call-text.mjs';
import {
  AUDIT_COMMAND_CHARS,
  AUDIT_INPUT_CHARS,
  AUDIT_REPORT_TIMEOUT_MS,
} from './constants.mjs';
import { hookInputSchema } from './gate-config.mjs';
import { maskSecrets } from './gate-rules.mjs';

/** @import { AuditEntry, DecidedGateResult } from './types.d.ts' */

/**
 * An audit entry as a hook reports it to the daemon: the daemon adds the time
 * and the reporting job itself, so a token cannot claim another job's.
 */
export const auditEntrySchema = z.strictObject({
  scope: z.string().min(1).max(64),
  decision: z.enum(['allow', 'deny', 'ask', 'error']),
  why: z.string().max(1000).optional(),
  cmd: z.string().max(Math.max(AUDIT_COMMAND_CHARS, AUDIT_INPUT_CHARS)),
  ref: z.string().max(100).nullable().optional(),
  approval: z.string().max(32).optional(),
  by: z.string().max(200).nullable().optional(),
});

/**
 * The audit line of a decision, or of an error that made the hook fail open.
 *
 * @param {object} entry - What happened
 * @param {string} entry.scope - Which agent the hook runs for
 * @param {unknown} entry.input - The hook's parsed input
 * @param {DecidedGateResult} [entry.result] - The decision
 * @param {unknown} [entry.error] - The error, when there is no decision
 * @returns {AuditEntry} The line's fields after the timestamp
 */
const auditFields = ({ scope, input, result, error }) => {
  if (!result) {
    return {
      scope,
      decision: 'error',
      why:
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error),
      cmd: cutText(maskSecrets(JSON.stringify(input)), AUDIT_INPUT_CHARS),
    };
  }

  const call = hookInputSchema.parse(input);

  return {
    scope,
    decision: result.decision,
    why: result.verdict?.why,
    cmd: maskSecrets(describeCall(call.tool_name, call.tool_input ?? {})).slice(
      0,
      AUDIT_COMMAND_CHARS
    ),
    ...(result.approval
      ? {
          ref: result.approval.ref,
          approval: result.approval.state,
          by: result.approval.decidedBy,
        }
      : {}),
  };
};

/**
 * Appends one entry to an audit log, stamped with the time.
 *
 * @param {string} file - The audit log
 * @param {{ t: string } & Record<string, unknown>} line - The stamped entry
 * @returns {Promise<void>}
 */
export const appendAuditLine = async (file, line) => {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await appendFile(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
};

/**
 * Sends one entry to the daemon's audit log (`POST
 * /api/v1/security/gate/audit`), for a hook that cannot write the log itself.
 *
 * @param {object} options - Where to send it and what
 * @param {string} options.url - Vespiary base URL
 * @param {string} options.token - Bearer token (orchestrator or agent role)
 * @param {AuditEntry} options.entry - The entry
 * @param {typeof fetch} [options.fetch] - The fetch implementation, for tests
 * @returns {Promise<boolean>} Whether the daemon recorded it
 */
const reportAudit = async ({ url, token, entry, fetch: fetchImpl = fetch }) => {
  try {
    const response = await fetchImpl(
      `${url.replace(/\/+$/, '')}/api/v1/security/gate/audit`,
      {
        redirect: 'error',
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(entry),
        signal: AbortSignal.timeout(AUDIT_REPORT_TIMEOUT_MS),
      }
    );

    return response.ok;
  } catch {
    return false;
  }
};

/**
 * Records one gate decision, best effort: a full disk or an unreachable
 * daemon must not turn the gate into a denial of every tool call. A hook with
 * a daemon to talk to reports the entry there, because an isolated job's
 * agent user cannot see the logs directory; it falls back to the file.
 *
 * @param {object} entry - What happened
 * @param {string | null} entry.file - The audit log, or null for none
 * @param {() => Date} entry.now - The clock
 * @param {string} entry.scope - Which agent the hook runs for
 * @param {unknown} entry.input - The hook's parsed input
 * @param {DecidedGateResult} [entry.result] - The decision
 * @param {unknown} [entry.error] - The error, when there is no decision
 * @param {{ url: string, token: string, fetch?: typeof fetch } | null}
 * [entry.server] - The daemon to report to, when the hook has one
 * @returns {Promise<void>}
 */
export const writeAudit = async ({ file, now, server, ...entry }) => {
  const fields = auditFields(entry);

  if (server) {
    const reported = await reportAudit({ ...server, entry: fields });

    if (reported) {
      return;
    }
  }

  if (!file) {
    return;
  }

  try {
    await appendAuditLine(file, { t: now().toISOString(), ...fields });
  } catch {
    // A failed fallback write must leave the gate decision intact.
  }
};
