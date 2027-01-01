import { join } from 'node:path';

import manifest from './claude-adapter/package.json' with { type: 'json' };

/** The one adapter so far, which speaks ACP for Claude Code. */
export const ADAPTER_PACKAGE = '@agentclientprotocol/claude-agent-acp';

/** Only a Vespiary release moves it. */
export const ADAPTER_VERSION = manifest.dependencies[ADAPTER_PACKAGE];

/** The manifest and lockfile that `npm ci` installs it from. */
export const ADAPTER_MANIFEST = join(import.meta.dirname, 'claude-adapter');

/** The oldest Claude Code the adapter's SDK works with. */
export const ADAPTER_MIN_CLI = '2.1.327';

/** Where the guard reads what it lets through. */
export const GUARD_ENV = 'VESPIARY_ACP_GUARD';

/**
 * The permission modes the adapter can set. It does not offer `dontAsk`, so a
 * run with that stays on the CLI.
 */
export const ADAPTER_MODES = Object.freeze([
  'default',
  'acceptEdits',
  'plan',
  'auto',
  'bypassPermissions',
]);

/**
 * How much each mode of Claude Code may do without being asked, so that a run
 * ends only when the agent may do more than it was given. A mode that is not
 * here counts as more than any.
 */
export const MODE_REACH = Object.freeze(
  new Map([
    ['plan', 0],
    ['dontAsk', 1],
    ['default', 1],
    ['acceptEdits', 2],
    ['auto', 3],
    ['bypassPermissions', 4],
  ])
);

/** The record the bridge prints when the CLI runs in the adapter's place. */
export const FALLBACK_RECORD = 'vespiary_fallback';

/** The longest reason such a record, and a job, keeps. */
export const FALLBACK_MAX = 300;

/**
 * The records `claude -p --output-format stream-json` prints, which the job's
 * parser and transcript read. Pieces of a message still being written are left
 * out, so a key is never split over two records.
 */
export const RAW_MESSAGES = Object.freeze([
  { type: 'system', subtype: 'init' },
  { type: 'assistant' },
  { type: 'user' },
  { type: 'result' },
  { type: 'rate_limit_event' },
]);

/** The longest line the adapter may send. */
export const LINE_MAX = 10 * 1024 * 1024;

/** How long the adapter has to start a session before the CLI runs instead. */
export const START_TIMEOUT_MS = 120_000;

/** How long the adapter has to leave once its input is closed. */
export const LEAVE_TIMEOUT_MS = 5000;
