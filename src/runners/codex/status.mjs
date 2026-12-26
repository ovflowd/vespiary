import { z } from 'zod';

import { unavailable } from '#core/errors.mjs';
import { cutText, parseJsonOrNull } from '#core/text.mjs';

import { START_MARKER } from './constants.mjs';

/** The longest untrusted Codex text kept in a status. */
const MAX_TEXT = 500;

/**
 * What `codex remote-control --json` prints once the server is ready. Codex
 * exits non-zero instead when remote control is errored or disabled.
 */
const startStatusSchema = z.object({
  mode: z.enum(['foreground', 'daemon']),
  status: z.string().max(32),
  serverName: z.string().max(MAX_TEXT).optional(),
  environmentId: z.string().max(MAX_TEXT).nullable().optional(),
  timedOut: z.boolean().optional(),
});

/**
 * What `codex remote-control pair --json` prints. `pairingCode` is the
 * QR payload and `manualPairingCode` the code a person types; both are
 * secrets, and only the second is ever shown.
 */
const pairSchema = z.object({
  pairingCode: z.string().min(1).max(4096),
  manualPairingCode: z.string().min(4).max(64),
  environmentId: z.string().max(MAX_TEXT).nullable().optional(),
  expiresAt: z.number().int().positive(),
});

/** Lines that look like the reason a server stopped. */
const ERROR_LINE = /error|failed|requires|denied|unauthori[sz]ed/i;

/**
 * Errors that mean the ChatGPT login is missing, expired or revoked: the
 * server keeps running, but no paired device can reach it.
 */
const AUTH_ERROR =
  /authenticat|unauthori[sz]ed|\b401\b|expired|revoked|log(?:ged)? ?(?:in|out)|sign(?:ed)? ?in/i;

/**
 * Whether an error line from the server's log reads like a login problem.
 * Codex's wording is not an API, so this is a hint that degrades an
 * instance, never one that stops it.
 *
 * @param {string | null} line - The line, or null when there was none
 * @returns {boolean} Whether it looks like an auth error
 */
export const isAuthError = line => line !== null && AUTH_ERROR.test(line);

/**
 * Ignore plain log lines interspersed with structured status events.
 *
 * @param {string} line - The line
 * @returns {unknown} The value, or null
 */
const jsonLine = line => {
  if (!line.startsWith('{')) {
    return null;
  }

  return parseJsonOrNull(line);
};

/**
 * What the server's log says about its current run: the `--json` status the
 * foreground mode prints when ready, and the last line that reads like an
 * error. Only lines after the newest start marker count. The text comes from
 * a process its sessions share a user with, so it is a hint for admins,
 * never a decision.
 *
 * @param {string} text - The end of the log
 * @returns {{ started: boolean, connected: boolean | null,
 * serverName: string | null, lastError: string | null }} What it says
 */
export const readServerLog = text => {
  const at = text.lastIndexOf(START_MARKER);

  if (at === -1) {
    return {
      started: false,
      connected: null,
      serverName: null,
      lastError: null,
    };
  }

  const lines = text
    .slice(at + START_MARKER.length)
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
  let connected = null;
  let serverName = null;
  let lastError = null;

  for (const line of lines) {
    const parsed = startStatusSchema.safeParse(jsonLine(line));

    if (parsed.success) {
      connected = parsed.data.status === 'connected';
      serverName = parsed.data.serverName ?? null;
    } else if (ERROR_LINE.test(line)) {
      lastError = cutText(line, MAX_TEXT);
    }
  }

  return { started: true, connected, serverName, lastError };
};

/**
 * The manual pairing code from what `pair --json` printed.
 *
 * @param {string | null} text - The output, or null when there was none
 * @returns {{ code: string, expiresAt: number }} The code to show once, and
 * when it expires (ms)
 */
export const readPairOutput = text => {
  const parsed = pairSchema.safeParse(jsonLine((text ?? '').trim()));

  if (!parsed.success) {
    throw unavailable(
      'codex printed no pairing code: see vespiary runners logs for why'
    );
  }

  return {
    code: parsed.data.manualPairingCode,
    expiresAt: parsed.data.expiresAt * 1000,
  };
};
