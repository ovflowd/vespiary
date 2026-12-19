import { z } from 'zod';

import { MINUTE_MS } from '#core/constants.mjs';
import { newestWindows } from '#providers/usage-windows.mjs';

import { setCooldown } from './account-limits.mjs';
import {
  MODEL_WINDOW_KINDS,
  USAGE_HEADROOM_STEP,
  USAGE_WINDOW_DEFAULT_MINUTES,
  USAGE_WINDOW_FULL_PERCENT,
  USAGE_WINDOW_MAX_MINUTES,
  USAGE_WINDOWS_KV,
  USAGE_WINDOWS_MAX,
} from './constants.mjs';
import { getValue, setValue } from './kv.mjs';
import { bindOperations, parseInput } from './utils.mjs';

/** @import { ObservedWindow } from '#providers/types.d.ts' */
/**
 * @import {
 *   Account,
 *   ServiceDeps,
 *   UsageWindowsRecord,
 * } from './types.d.ts'
 */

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

export const storedWindowsSchema = z.array(usageWindowSchema);
const usageWindowsSchema = storedWindowsSchema.max(USAGE_WINDOWS_MAX);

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
  windows: storedWindowsSchema,
});

const agentRecordSchema = recordSchema.extend({ windows: usageWindowsSchema });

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
export const windowActive = (window, now) =>
  window.resetsAt === null
    ? window.observedAt +
        (window.windowMinutes ?? USAGE_WINDOW_DEFAULT_MINUTES) * MINUTE_MS >
      now
    : window.resetsAt > now;

/**
 * The fullest account-wide window that still applies, for scheduling.
 *
 * @param {ObservedWindow[]} windows - An account's windows
 * @param {number} now - The current time
 * @returns {number | null} Its used percentage, or null when none applies
 */
export const peakPercent = (windows, now) => {
  const used = windows
    .filter(
      window =>
        window.usedPercent !== null &&
        !MODEL_WINDOW_KINDS.includes(window.kind) &&
        windowActive(window, now)
    )
    .map(window => /** @type {number} */ (window.usedPercent));

  return used.length > 0 ? Math.max(...used) : null;
};

/**
 * The windows saved under a key.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @param {string} key - The kv key
 * @returns {Promise<UsageWindowsRecord | null>} The record, or null
 */
const readRecord = async (deps, key) => {
  const value = await getValue(deps, USAGE_WINDOWS_KV, key);
  const parsed = recordSchema.safeParse(value);

  return parsed.success ? parsed.data : null;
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
 * Coarse headroom, so small differences leave the order to least recent use.
 *
 * @param {number | null} peak - The fullest window, null when unknown
 * @returns {number} Higher means more room; unknown counts as empty
 */
const headroomStep = peak =>
  Math.floor((USAGE_WINDOW_FULL_PERCENT - (peak ?? 0)) / USAGE_HEADROOM_STEP);

/**
 * Orders the accounts a run may use: an account whose usage windows were last
 * reported full is left out until they reset, then higher weight first, then
 * more headroom, then least recently used.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @param {Account[]} accounts - The accounts free to use
 * @param {number} now - The current time
 * @returns {Promise<Account[]>} The candidates, best first
 */
export const rankByHeadroom = async (deps, accounts, now) => {
  /** @type {{ account: Account, peak: number | null }[]} */
  const rated = [];
  for (const account of accounts) {
    const windows = await accountWindows(deps, account.id);
    rated.push({ account, peak: peakPercent(windows, now) });
  }

  return rated
    .filter(({ peak }) => peak === null || peak < USAGE_WINDOW_FULL_PERCENT)
    .toSorted(
      (a, b) =>
        b.account.weight - a.account.weight ||
        headroomStep(b.peak) - headroomStep(a.peak) ||
        (a.account.lastUsedAt ?? 0) - (b.account.lastUsedAt ?? 0)
    )
    .map(({ account }) => account);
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
 * @param {boolean} monthly - Direct quota responses can span a month
 * @returns {ObservedWindow} The window, bounded
 */
const boundWindow = (window, now, monthly) => {
  const maxMinutes = monthly ? 31 * 24 * 60 : USAGE_WINDOW_MAX_MINUTES;
  const observedAt = Math.min(window.observedAt, now);
  const windowMinutes =
    window.windowMinutes === null
      ? null
      : Math.min(window.windowMinutes, USAGE_WINDOW_MAX_MINUTES);
  const latestReset = observedAt + (windowMinutes ?? maxMinutes) * MINUTE_MS;

  return {
    ...window,
    observedAt,
    windowMinutes,
    resetsAt:
      window.resetsAt === null ? null : Math.min(window.resetsAt, latestReset),
  };
};

const RESET_TOLERANCE_MS = 5 * MINUTE_MS;

/**
 * @param {ObservedWindow} prior - Earlier reset of the same kind
 * @param {ObservedWindow} next - Next reset in chronological order
 * @returns {boolean} Whether both readings describe one quota period
 */
const samePeriod = (prior, next) => {
  if (prior.resetsAt === null || next.resetsAt === null) {
    return prior.resetsAt === next.resetsAt;
  }
  return next.resetsAt - prior.resetsAt <= RESET_TOLERANCE_MS;
};

/**
 * Combine active provider readings in reset order so jitter advances the
 * reset without letting a lower reading clear a limit before it expires.
 *
 * @param {ObservedWindow[]} windows - Active observations
 * @returns {ObservedWindow[]} Current and next periods, plus any other limits
 */
const quotaPeriods = windows => {
  /** @type {ObservedWindow[]} */
  const result = [];
  for (const group of Map.groupBy(windows, w => w.kind).values()) {
    /** @type {ObservedWindow[]} */
    const periods = [];
    for (const window of group.toSorted(
      (a, b) => (a.resetsAt ?? 0) - (b.resetsAt ?? 0)
    )) {
      const prior = periods.at(-1);
      if (!prior || !samePeriod(prior, window)) {
        periods.push(window);
        continue;
      }
      const difference = (window.usedPercent ?? -1) - (prior.usedPercent ?? -1);
      const fullest =
        difference > 0 ||
        (difference === 0 && window.observedAt >= prior.observedAt)
          ? window
          : prior;
      periods[periods.length - 1] = { ...fullest, resetsAt: window.resetsAt };
    }

    // Only informational periods can give up a slot.
    const ranked = periods.toSorted(
      (a, b) => (b.usedPercent ?? -1) - (a.usedPercent ?? -1)
    );
    const keep = new Set(ranked.slice(0, 2));
    for (const period of periods) {
      if (
        keep.has(period) ||
        (period.usedPercent ?? 0) >= USAGE_WINDOW_FULL_PERCENT
      ) {
        result.push(period);
      }
    }
  }
  return result.toSorted((a, b) => a.kind.localeCompare(b.kind));
};

/**
 * Apply the same bounds and expiry to account and credential readings.
 * @param {ObservedWindow[]} known - Stored observations
 * @param {ObservedWindow[]} incoming - New observations
 * @param {number} now - Current time
 * @param {boolean} direct - Measurements from a provider endpoint
 */
export const mergeUsageWindows = (known, incoming, now, direct) => {
  const reported = incoming.map(window =>
    boundWindow(
      window,
      now,
      direct && ['monthly', 'premium'].includes(window.kind)
    )
  );
  if (direct) {
    return quotaPeriods(
      [...known, ...reported].filter(window => windowActive(window, now))
    );
  }
  return newestWindows(
    known,
    reported.filter(
      window => window.resetsAt === null || windowActive(window, now)
    )
  );
};

/**
 * Records the usage windows a run reported, keeping the newest of each kind.
 *
 * @param {ServiceDeps} deps - The store, master key and clock
 * @param {z.input<typeof recordSchema>} input - Who ran and what it reported
 * @param {boolean} [direct] - Measurements from a provider endpoint
 * @returns {Promise<UsageWindowsRecord>} What is known now
 */
const record = async (deps, input, direct = false) => {
  const data = parseInput(
    direct ? recordSchema : agentRecordSchema,
    input,
    'usage windows'
  );
  const key = windowsKey(data);
  const known = await readRecord(deps, key);
  const now = deps.clock.now();
  const windows = mergeUsageWindows(
    known?.windows ?? [],
    data.windows,
    now,
    direct
  );
  /** @type {UsageWindowsRecord} */
  const next = { provider: data.provider, accountId: data.accountId, windows };
  await setValue(deps, { namespace: USAGE_WINDOWS_KV, key, value: next });

  return next;
};

/**
 * @param {ServiceDeps} deps - Store and clock
 * @param {Account} account - Verified account
 * @param {ObservedWindow[]} measured - Provider observations
 */
export const saveProbeWindows = async (deps, { provider, id }, measured) => {
  const { clock } = deps;
  const { windows } = await record(
    deps,
    { provider, accountId: id, windows: measured },
    true
  );
  const until = Math.max(
    0,
    ...windows
      .filter(
        w => (peakPercent([w], clock.now()) ?? 0) >= USAGE_WINDOW_FULL_PERCENT
      )
      .map(
        w =>
          w.resetsAt ??
          w.observedAt +
            (w.windowMinutes ?? USAGE_WINDOW_DEFAULT_MINUTES) * MINUTE_MS
      )
  );
  await setCooldown(deps, id, { source: 'probe', until: until || null });
};

/**
 * The windows of one account, or of a provider's runs without an account.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @param {{ provider: string, accountId: string | null }} source - Who ran
 * @returns {Promise<UsageWindowsRecord | null>} The record, or null when none
 * was seen
 */
const get = (deps, source) => readRecord(deps, windowsKey(source));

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
 * windows of removed accounts are left out.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @returns {Promise<(UsageWindowsRecord & { label: string | null })[]>} The
 * records, by provider and label
 */
const list = async deps => {
  const rows = await deps.store.all(
    'SELECT key FROM kv WHERE namespace = ? ORDER BY key',
    [USAGE_WINDOWS_KV]
  );
  const accounts = await deps.store.all('SELECT id, label FROM accounts');
  const labels = new Map(
    accounts.map(row => [String(row.id), String(row.label)])
  );
  /** @type {(UsageWindowsRecord & { label: string | null })[]} */
  const records = [];
  for (const row of rows) {
    const found = await readRecord(deps, String(row.key));
    if (!found || (found.accountId && !labels.has(found.accountId))) {
      continue;
    }

    records.push({
      ...found,
      label: found.accountId ? (labels.get(found.accountId) ?? null) : null,
    });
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
 * @returns The usage windows service
 */
export const createUsageWindowsService = deps =>
  bindOperations(deps, { record, get, ofOrchestrator, list });
