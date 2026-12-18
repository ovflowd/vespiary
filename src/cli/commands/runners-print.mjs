import { printGithubPool } from './runners-github.mjs';

/** @import { Column, CommandContext } from '../types.d.ts' */

/**
 * A pool's or slot's observed state.
 *
 * @param {any} row - The pool or slot
 * @returns {string} The state
 */
const stateCell = row => row.status?.state ?? 'unknown';

/**
 * How many sessions a pool serves.
 *
 * @param {any} row - The pool
 * @returns {number} The count
 */
const busyCell = row => row.status?.busy ?? 0;

/**
 * The runner id a slot's `/healthz` reported.
 *
 * @param {any} row - The slot
 * @returns {string} The id, or empty
 */
const runnerCell = row => row.status?.runnerId ?? '';

/** @type {Column[]} */
export const POOL_COLUMNS = [
  { key: 'name' },
  { key: 'kind' },
  { key: 'node', from: 'nodeId' },
  { key: 'desired' },
  { key: 'state', get: stateCell },
  { key: 'busy', get: busyCell, align: 'right' },
  { key: 'slots', from: 'instances', align: 'right' },
  { key: 'mcp', from: 'mcpEnabled', format: 'yesNo' },
  { key: 'secret', from: 'hasSecret', format: 'yesNo' },
];

/** @type {Column[]} */
const SLOT_COLUMNS = [
  { key: 'slot', from: 'n', align: 'right' },
  { key: 'desired' },
  { key: 'state', get: stateCell },
  { key: 'runner', get: runnerCell },
  { key: 'seen', from: 'observedAt', format: 'time' },
];

/**
 * Whether Vespiary saw a Codex instance's sign-in succeed.
 *
 * @param {any} row - The instance
 * @returns {string} yes, no, or the last error
 */
const signedInCell = row => {
  if (row.status?.signedIn) {
    return 'yes';
  }

  return row.status?.loginError ? 'failed' : 'no';
};

/** @type {Column[]} */
const CODEX_COLUMNS = [
  { key: 'instance', from: 'n', align: 'right' },
  { key: 'desired' },
  { key: 'state', get: stateCell },
  { key: 'signed in', get: signedInCell },
  { key: 'seen', from: 'observedAt', format: 'time' },
];

/**
 * Warns with the last error a pool's runner reported: untrusted text from
 * the vendor process, so it says where it came from.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} pool - The pool
 * @returns {void}
 */
const warnLastError = (ctx, pool) => {
  if (pool.status?.lastError) {
    ctx.out.warn(`last error (from the runner): ${pool.status.lastError}`);
  }
};

/**
 * Prints a pool of a kind without a printer of its own (Claude): its facts
 * and its slots.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} pool - The pool
 * @returns {void}
 */
const printSlotPool = (ctx, pool) => {
  ctx.out.pairs([
    ['name', pool.name],
    ['id', pool.id],
    ['kind', pool.kind],
    ['node', pool.nodeId],
    ['desired', pool.desired],
    ['state', pool.status?.state ?? 'unknown'],
    ['busy', pool.status?.busy ?? 0],
    ['label', pool.label ?? pool.name],
    ['mcp', pool.mcpEnabled ? 'yes' : 'no'],
    ['secret', pool.hasSecret ? `set (version ${pool.secretVersion})` : 'none'],
    ['options', JSON.stringify(pool.options)],
  ]);

  warnLastError(ctx, pool);
  ctx.out.table(pool.slots ?? [], SLOT_COLUMNS, { empty: 'no slots' });
};

/**
 * Prints a Codex pool: each instance is one ChatGPT login.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} pool - The pool
 * @returns {void}
 */
const printCodexPool = (ctx, pool) => {
  ctx.out.pairs([
    ['name', pool.name],
    ['id', pool.id],
    ['kind', pool.kind],
    ['node', pool.nodeId],
    ['desired', pool.desired],
    ['state', pool.status?.state ?? 'unknown'],
    ['mcp', pool.mcpEnabled ? 'yes' : 'no'],
    ['options', JSON.stringify(pool.options)],
  ]);
  ctx.out.warn(
    'experimental: each instance is one ChatGPT login and its paired devices, not a pool of runners'
  );
  warnLastError(ctx, pool);
  ctx.out.table(pool.slots ?? [], CODEX_COLUMNS, { empty: 'no instances' });
};

/**
 * How `runners show` prints a pool, by kind; other kinds print their slots.
 *
 * @type {Map<string, (ctx: CommandContext, pool: any) => void>}
 */
const PRINTERS = new Map([
  ['codex', printCodexPool],
  ['github', printGithubPool],
]);

/**
 * Prints a pool and its slots.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} pool - The pool
 * @returns {void}
 */
export const printPool = (ctx, pool) =>
  (PRINTERS.get(pool.kind) ?? printSlotPool)(ctx, pool);
