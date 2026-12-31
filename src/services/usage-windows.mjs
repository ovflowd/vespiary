import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { MINUTE_MS } from '#core/constants.mjs';
import { bindOperations } from '#core/operations.mjs';
import { parseInput } from '#core/validation.mjs';
import { SAME_RESET_MS } from '#providers/constants.mjs';
import { newestWindows } from '#providers/usage-windows.mjs';

import {
  MODEL_WINDOW_KINDS,
  USAGE_WINDOW_DEFAULT_MINUTES,
  USAGE_WINDOW_FULL_PERCENT,
  USAGE_WINDOW_HIGH_PERCENT,
  USAGE_WINDOW_MAX_MINUTES,
  USAGE_WINDOWS_KV,
  USAGE_WINDOWS_MAX,
} from './constants.mjs';
import { getValues, setValue } from './kv.mjs';

/** @import { ObservedWindow } from '#providers/types.d.ts' */
/**
 * @import {
 *   Account,
 *   ServiceDeps,
 *   UsageWindowsRecord,
 * } from './types.d.ts'
 */
/** @import { BoundOperations } from './types.d.ts' */

const WEEK_MINUTES = 7 * 24 * 60;

/**
 * One usage window as a run reported it. Agents write status.json and the
 * windows come from CLI output, so every field is checked.
 */
const usageWindowSchema = z.object({
  kind: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
  usedPercent: z.number().min(0).max(1000).nullable(),
  resetsAt: z.number().int().min(0).nullable(),
  windowMinutes: z
    .number()
    .int()
    .positive()
    .max(WEEK_MINUTES * 5)
    .nullable(),
  observedAt: z.number().int().min(0),
});

const usageWindowsSchema = z.array(usageWindowSchema).max(USAGE_WINDOWS_MAX);

/**
 * Windows in a file an agent wrote: malformed ones are dropped rather than
 * costing the file the rest of what it says.
 */
export const lenientWindowsSchema = z.unknown().transform(value => {
  const parsed = usageWindowsSchema.safeParse(value);

  return parsed.success ? parsed.data : undefined;
});

const recordSchema = z.strictObject({
  provider: z.string().min(1).max(64),
  accountId: z.string().min(1).max(64).nullable(),
  windows: usageWindowsSchema,
});

/**
 * The kv key of an account's windows, or of a provider's runs without one.
 *
 * @param {{ provider: string, accountId: string | null }} source - Who ran
 * @returns {string} The key
 */
const windowsKey = ({ provider, accountId }) =>
  accountId ? `account:${accountId}` : `default:${provider}`;

/**
 * Whose windows the orchestrator's latest state event points to. An event
 * older than its `accountId` field does not say which account that was, so it
 * points to none rather than to the provider's own login.
 *
 * @param {Record<string, unknown> | undefined} state - The event's data
 * @returns {{ provider: string, accountId: string | null } | null} The source,
 * or null when it is not known
 */
const orchestratorWindowsSource = state => {
  if (typeof state?.provider !== 'string' || !('accountId' in state)) {
    return null;
  }

  return {
    provider: state.provider,
    accountId: typeof state.accountId === 'string' ? state.accountId : null,
  };
};

/**
 * Whether a window still describes the present: its reset has not passed or,
 * when it gave none, it was seen less than a window's length ago.
 *
 * @param {ObservedWindow} window - The window
 * @param {number} now - The current time
 * @returns {boolean} True while it applies
 */
export const windowActive = (window, now) => resetTime(window) > now;

/** @param {ObservedWindow} window - Usage observation
 * @returns {number} Reported reset time, else the observation plus the window
 * length. */
const resetTime = window =>
  window.resetsAt ??
  window.observedAt +
    (window.windowMinutes ?? USAGE_WINDOW_DEFAULT_MINUTES) * MINUTE_MS;

/** @param {ObservedWindow[]} windows - All observations
 * @param {number} now - Sampling time
 * @returns {ObservedWindow[]} Active, measured windows that are not limited to
 * one model. */
const accountWide = (windows, now) =>
  windows.filter(
    window =>
      window.usedPercent !== null &&
      !MODEL_WINDOW_KINDS.includes(window.kind) &&
      windowActive(window, now)
  );

/**
 * The fullest account-wide window that still applies, for scheduling.
 *
 * @param {ObservedWindow[]} windows - An account's windows
 * @param {number} now - The current time
 * @returns {number | null} Its used percentage, or null when none applies
 */
export const peakPercent = (windows, now) => {
  const used = accountWide(windows, now).map(
    window => /** @type {number} */ (window.usedPercent)
  );

  return used.length > 0 ? Math.max(...used) : null;
};

/**
 * The windows saved under several keys.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @param {string[]} keys - The kv keys
 * @returns {Promise<Map<string, UsageWindowsRecord>>} The valid records by key
 */
const readRecords = async (deps, keys) => {
  const values = await getValues(deps, USAGE_WINDOWS_KV, keys);
  /** @type {Map<string, UsageWindowsRecord>} */
  const records = new Map();
  for (const [key, value] of values) {
    const parsed = recordSchema.safeParse(value);
    if (parsed.success) {
      records.set(key, parsed.data);
    }
  }

  return records;
};

/**
 * The windows saved under a key.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @param {string} key - The kv key
 * @returns {Promise<UsageWindowsRecord | null>} The record, or null
 */
const readRecord = async (deps, key) => {
  const records = await readRecords(deps, [key]);

  return records.get(key) ?? null;
};

/**
 * An account's last seen usage windows.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @param {string} accountId - The account
 * @returns {Promise<ObservedWindow[]>} Its windows, empty when none was seen
 */
const accountWindows = async (deps, accountId) => {
  const record = await readRecord(
    deps,
    windowsKey({ provider: '', accountId })
  );

  return record?.windows ?? [];
};

/**
 * Rates the accounts a run may use by weight times the room left in their
 * fullest window; no report counts as empty. An account whose windows were
 * last reported full is left out until they reset.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @param {Account[]} accounts - The accounts free to use
 * @param {number} now - The current time
 * @returns {Promise<{ account: Account, high: boolean, odds: number }[]>} The
 * accounts with room, and whether each is close to its limit
 */
const rateByHeadroom = async (deps, accounts, now) => {
  const records = await readRecords(
    deps,
    accounts.map(({ id }) => windowsKey({ provider: '', accountId: id }))
  );
  const rated = [];
  for (const account of accounts) {
    const key = windowsKey({ provider: '', accountId: account.id });
    const used = peakPercent(records.get(key)?.windows ?? [], now) ?? 0;
    if (used < USAGE_WINDOW_FULL_PERCENT) {
      rated.push({
        account,
        high: used >= USAGE_WINDOW_HIGH_PERCENT,
        odds: account.weight * (USAGE_WINDOW_FULL_PERCENT - used),
      });
    }
  }

  return rated;
};

/**
 * Draws the order in which a run tries the accounts it may use. Random
 * exponential waiting times keep the odds the same for every next account
 * once the ones before it are out. Those close to their limit come last.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @param {Account[]} accounts - The accounts free to use
 * @param {number} now - The current time
 * @returns {Promise<Account[]>} The candidates, in the order drawn
 */
export const rankByHeadroom = async (deps, accounts, now) => {
  const rated = await rateByHeadroom(deps, accounts, now);

  return rated
    .map(({ account, high, odds }) => ({
      account,
      high,
      wait: odds ? -Math.log1p(-Math.random()) / odds : Infinity,
    }))
    .toSorted((a, b) => Number(a.high) - Number(b.high) || a.wait - b.wait || 0)
    .map(({ account }) => account);
};

/**
 * The chance each of a provider's accounts has of the next Automatic run.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @param {Account[]} accounts - The accounts Automatic runs may use now
 * @param {number} now - The current time
 * @returns {Promise<Map<string, number>>} Percentages by account id
 */
export const accountShares = async (deps, accounts, now) => {
  const rated = await rateByHeadroom(deps, accounts, now);
  const roomy = rated.filter(({ high }) => !high);
  const pool = roomy.length ? roomy : rated;
  const total = pool.reduce((sum, { odds }) => sum + odds, 0);

  return new Map(
    pool.map(({ account, odds }) => [account.id, (100 * odds) / total])
  );
};

/**
 * When an account whose usage windows are full has room again.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @param {string} accountId - The account
 * @param {number} now - The current time
 * @returns {Promise<number>} The last reset of its full windows
 */
export const roomAgainAt = async (deps, accountId, now) => {
  const windows = await accountWindows(deps, accountId);

  return usedUntil(windows, USAGE_WINDOW_FULL_PERCENT, now);
};

/**
 * Forgets an account's windows: it was removed, or its credential changed and
 * may be another subscription now.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} accountId - The account
 * @returns {Promise<void>}
 */
export const forgetAccountWindows = async ({ store }, accountId) => {
  await store.run('DELETE FROM kv WHERE namespace = ? AND key = ?', [
    USAGE_WINDOWS_KV,
    windowsKey({ provider: '', accountId }),
  ]);
};

/**
 * Keeps a reported window within what the daemon can vouch for: it cannot have
 * been seen later than now, nor reset or last longer than a week and a day.
 * Agents can write what the windows are read from, and a node's clock can run
 * ahead; without this one far-future observation would win over every real
 * one and keep its account skipped for good.
 *
 * @param {ObservedWindow} window - The window as reported
 * @param {number} now - The daemon's time
 * @returns {ObservedWindow} The window, bounded
 */
export const boundWindow = (window, now) => {
  const observedAt = Math.min(window.observedAt, now);
  const windowMinutes =
    window.windowMinutes === null
      ? null
      : Math.min(window.windowMinutes, USAGE_WINDOW_MAX_MINUTES);
  const latestReset =
    observedAt + (windowMinutes ?? USAGE_WINDOW_MAX_MINUTES) * MINUTE_MS;

  return {
    ...window,
    observedAt,
    windowMinutes,
    resetsAt:
      window.resetsAt === null ? null : Math.min(window.resetsAt, latestReset),
  };
};

/** @param {ObservedWindow[]} windows - All observations
 * @param {number} percent - Usage threshold
 * @param {number} now - Sampling time
 * @returns {number} When the last window at the threshold resets, 0 for none */
const usedUntil = (windows, percent, now) =>
  Math.max(
    0,
    ...accountWide(windows, now)
      .filter(w => (w.usedPercent ?? 0) >= percent)
      .map(resetTime)
  );

/** @param {ObservedWindow[]} windows - All observations
 * @param {number} now - Sampling time
 * @returns {ReturnType<typeof usedUntil>} When use drops below the high
 * threshold. */
const highUntil = (windows, now) =>
  usedUntil(windows, USAGE_WINDOW_HIGH_PERCENT, now);

/** Report threshold crossings and changes to the last high window's reset.
 * @param {ServiceDeps} deps - Services
 * @param {UsageWindowsRecord|null} known - Previous observation
 * @param {UsageWindowsRecord} next - Updated account
 * @param {number} now - Sampling time */
async function usageAlert(deps, known, next, now) {
  const before = highUntil(known?.windows ?? [], now);
  const expiresAt = highUntil(next.windows, now);
  if (Math.abs(before - expiresAt) < SAME_RESET_MS) {
    return;
  }
  const used = peakPercent(next.windows, now) ?? 0;
  const high = expiresAt > now;
  const { provider, accountId } = next;
  await deps.tx.append(
    'alert',
    { kind: 'provider', id: provider },
    {
      kind: high ? 'usage.high' : 'usage.normal',
      level: high ? 'warn' : 'info',
      accountId,
      subjectTitle: provider,
      text: high
        ? `Usage at ${Math.round(used)}% of the account limit`
        : 'Usage below 90% again',
      ...(high ? { expiresAt, cta: 'Open usage' } : {}),
      ...(high && before > now ? { notifyChat: false } : {}),
      details: { usedPercent: used, resetsAt: high ? expiresAt : null },
    }
  );
}

/**
 * Records the usage windows a run reported, keeping the newest of each kind.
 *
 * @param {ServiceDeps} deps - The store, master key and clock
 * @param {z.input<typeof recordSchema>} input - Who ran and what it reported
 * @returns {Promise<UsageWindowsRecord>} What is known now
 */
const record = async (deps, input) => {
  const data = parseInput(recordSchema, input, 'usage windows');
  const key = windowsKey(data);
  const known = await readRecord(deps, key);
  const now = deps.clock.now();
  const reported = data.windows.map(window => boundWindow(window, now));
  const windows = newestWindows(known?.windows ?? [], reported).slice(
    0,
    USAGE_WINDOWS_MAX
  );
  /** @type {UsageWindowsRecord} */
  const next = { provider: data.provider, accountId: data.accountId, windows };
  // An idle orchestrator reports the same reading every minute.
  if (isDeepStrictEqual(known, next)) {
    return next;
  }

  // Together: the same reading comes again, but would never warn again.
  await deps.tx.run(async () => {
    await setValue(deps, { namespace: USAGE_WINDOWS_KV, key, value: next });
    await deps.tx.changed('account');
    await usageAlert(deps, known, next, now);
  });
  return next;
};

/**
 * The windows of one account, or of a provider's runs without an account.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @param {{ provider: string, accountId: string | null }} source - Who ran
 * @returns {Promise<UsageWindowsRecord | null>} The record, or null when none
 * was seen
 */
const get = async (deps, source) => {
  if (source.accountId) {
    const enabled = await deps.store.get(
      'SELECT id FROM accounts WHERE id = ? AND enabled = 1',
      [source.accountId]
    );
    if (!enabled) {
      return null;
    }
  }
  return readRecord(deps, windowsKey(source));
};

/**
 * The windows of the account the orchestrator's latest state event names.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @param {Record<string, unknown> | undefined} state - The event's data
 * @returns {Promise<UsageWindowsRecord | null>} The record, or null when the
 * event names no account or none was seen
 */
const ofOrchestrator = (deps, state) => {
  const source = orchestratorWindowsSource(state);

  return source ? get(deps, source) : Promise.resolve(null);
};

/**
 * Every account's and provider's last seen windows, with the account's label;
 * windows of disabled or removed accounts are left out.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @param {{includeUnreportedCodex?:boolean}} [options] - Include enabled Codex accounts awaiting a first reading
 * @returns {Promise<(UsageWindowsRecord & { label: string | null })[]>} The
 * records, by provider and label
 */
const list = async (deps, { includeUnreportedCodex = false } = {}) => {
  const rows = await deps.store.all(
    'SELECT key FROM kv WHERE namespace = ? ORDER BY key',
    [USAGE_WINDOWS_KV]
  );
  const accounts = await deps.store.all(
    'SELECT id, label, provider FROM accounts WHERE enabled = 1'
  );
  const labels = new Map(
    accounts.map(row => [String(row.id), String(row.label)])
  );
  const keys = rows.map(row => String(row.key));
  const seen = await readRecords(deps, keys);
  /** @type {(UsageWindowsRecord & { label: string | null })[]} */
  const records = [];
  for (const key of keys) {
    const found = seen.get(key);
    if (!found || (found.accountId && !labels.has(found.accountId))) {
      continue;
    }

    records.push({
      ...found,
      label: found.accountId ? (labels.get(found.accountId) ?? null) : null,
    });
  }

  if (includeUnreportedCodex) {
    const reported = new Set(records.map(entry => entry.accountId));
    for (const account of accounts) {
      const accountId = String(account.id);
      if (account.provider === 'codex' && !reported.has(accountId)) {
        records.push({
          provider: 'codex',
          accountId,
          label: String(account.label),
          windows: [],
        });
      }
    }
  }

  return records.toSorted(
    (a, b) =>
      a.provider.localeCompare(b.provider) ||
      (a.label ?? '').localeCompare(b.label ?? '')
  );
};

/**
 * The usage windows (5-hour session, weekly) of each provider account, as
 * runs last reported them.
 *
 * @param {ServiceDeps} deps - The store, master key and clock
 * @returns {BoundOperations<{ record: typeof record, get: typeof get,
 * ofOrchestrator: typeof ofOrchestrator, list: typeof list }>} The usage window
 * operations.
 */
export const createUsageWindowsService = deps =>
  bindOperations(deps, { record, get, ofOrchestrator, list });

/** Codex readings shared by the node that owns the accounts. */
export const codexLimitReports = z
  .array(
    recordSchema.extend({
      provider: z.literal('codex'),
      label: z.string().max(200).nullable(),
    })
  )
  .max(100);
