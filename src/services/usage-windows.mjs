import { z } from 'zod';

import { MINUTE_MS } from '#core/constants.mjs';
import { newestWindows } from '#providers/usage-windows.mjs';

import {
  MODEL_WINDOW_KINDS,
  USAGE_HEADROOM_STEP,
  USAGE_WINDOW_DEFAULT_MINUTES,
  USAGE_WINDOW_FULL_PERCENT,
  USAGE_WINDOW_MAX_MINUTES,
  USAGE_WINDOWS_KV,
  USAGE_WINDOWS_MAX,
} from './constants.mjs';
import { createKvService, getValue, setValue } from './kv.mjs';
import { bindOperations, parseInput } from './utils.mjs';

/** @import { ObservedWindow } from '#providers/types.d.ts' */
/**
 * @import {
 *   Account,
 *   ServiceDeps,
 *   UsageWindowsRecord,
 * } from './types.d.ts'
 */

/** @typedef {ServiceDeps & {settings:import('./types.d.ts').SettingsService}} WindowDeps */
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
 * Account-wide windows must all have reset before a job can start.
 * @param {ServiceDeps} deps - Services
 * @param {string} id - Account
 */
export const fullUntil = async (deps, id) => {
  const windows = await accountWindows(deps, id);
  return Math.max(
    0,
    ...windows
      .filter(w => (peakPercent([w], deps.clock.now()) ?? 0) >= 100)
      .map(
        w =>
          w.resetsAt ??
          w.observedAt +
            (w.windowMinutes ?? USAGE_WINDOW_DEFAULT_MINUTES) * MINUTE_MS
      )
  );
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
  await store.run(
    "DELETE FROM kv WHERE namespace IN ('usage-history','usage-stale') AND key = ?",
    [`account:${accountId}`]
  );
  await store.run(
    "DELETE FROM kv WHERE namespace = 'usage-alerts' AND substr(key,1,?) = ?",
    [accountId.length + 9, `account:${accountId}:`]
  );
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
const boundWindow = (window, now) => {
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

/**
 * Claim each threshold once across nodes, even when reset estimates drift.
 * @param {WindowDeps} deps - Service dependencies
 * @param {UsageWindowsRecord} record - Latest readings
 */
const notify = async (deps, record) => {
  const { accountId, provider, windows } = record;
  const now = deps.clock.now();
  const swarm = await deps.settings.get('swarm');
  const config = swarm.usageAlerts?.[accountId ?? provider];

  for (const window of windows) {
    if (!windowActive(window, now) || window.usedPercent === null) {
      continue;
    }
    const until =
      window.resetsAt ??
      window.observedAt +
        (window.windowMinutes ?? USAGE_WINDOW_DEFAULT_MINUTES) * MINUTE_MS;
    if (
      accountId &&
      config?.pause &&
      window.usedPercent >= 100 &&
      !MODEL_WINDOW_KINDS.includes(window.kind)
    ) {
      await deps.store.run(
        'UPDATE accounts SET cooldown_until = ? WHERE id = ? AND provider = ? AND COALESCE(cooldown_until,0) < ?',
        [until, accountId, provider, until]
      );
    }
    await alertThresholds(deps, record, window, {
      until,
      thresholds: config?.thresholds ?? [80, 90, 100],
    });
  }
};

/**
 * @param {WindowDeps} deps - Services
 * @param {UsageWindowsRecord} record - Source
 * @param {ObservedWindow} window - Current window
 * @param {{until:number,thresholds:number[]}} options - Alert policy
 */
const alertThresholds = async (deps, record, window, { until, thresholds }) => {
  const { provider, accountId } = record;
  const kv = createKvService(deps);
  const now = deps.clock.now();
  for (const threshold of thresholds) {
    if ((window.usedPercent ?? 0) < threshold) {
      continue;
    }
    const key = `${windowsKey(record)}:${window.kind}:${threshold}`;
    const last = await kv.get('usage-alerts', key);
    if (last > now) {
      continue;
    }
    const claimed = await kv.compareAndSet('usage-alerts', key, last, until);
    if (claimed) {
      const minutes = Math.ceil((until - now) / MINUTE_MS);
      const duration =
        minutes >= 60 ? `${Math.ceil(minutes / 60)}h` : `${minutes}m`;
      await deps.tx.append(
        'alert',
        { kind: 'account', id: accountId ?? provider },
        {
          kind: 'usage.threshold',
          level: threshold === 100 ? 'error' : 'warn',
          threshold,
          until,
          text: `${provider} ${accountId ?? 'default'} ${window.kind} reached ${threshold}% · resets in ${duration}`,
        }
      );
    }
  }
};
/**
 * Record and notify in the same transaction.
 * @param {WindowDeps} deps - Services
 * @param {z.input<typeof recordSchema>} input - Readings
 */
const record = (deps, input) =>
  deps.tx.run(async () => {
    const next = await save(deps, input);
    await notify(deps, next);
    return next;
  });
/**
 * Records the usage windows a run reported, keeping the newest of each kind.
 *
 * @param {WindowDeps} deps - The store, master key and clock
 * @param {z.input<typeof recordSchema>} input - Who ran and what it reported
 * @returns {Promise<UsageWindowsRecord>} What is known now
 */
const save = async (deps, input) => {
  const data = parseInput(recordSchema, input, 'usage windows');
  const key = windowsKey(data);
  const known = await readRecord(deps, key);
  const now = deps.clock.now();
  const reported = data.windows.map(window => boundWindow(window, now));
  await saveHistory(deps, key, reported);
  const windows = newestWindows(known?.windows ?? [], reported).slice(
    0,
    USAGE_WINDOWS_MAX
  );
  /** @type {UsageWindowsRecord} */
  const next = { provider: data.provider, accountId: data.accountId, windows };
  await setValue(deps, { namespace: USAGE_WINDOWS_KV, key, value: next });

  return next;
};

/**
 * The windows of one account, or of a provider's runs without an account.
 *
 * @param {WindowDeps} deps - The store and master key
 * @param {{ provider: string, accountId: string | null }} source - Who ran
 * @returns {Promise<UsageWindowsRecord | null>} The record, or null when none
 * was seen
 */
const get = (deps, source) => readRecord(deps, windowsKey(source));

/**
 * The windows of the account the orchestrator's latest state event names.
 *
 * @param {WindowDeps} deps - The store and master key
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
 * @param {WindowDeps} deps - The store and master key
 * @returns {Promise<(UsageWindowsRecord & { label: string | null })[]>} The
 * records, by provider and label
 */
const list = async deps => {
  const rows = await deps.store.all(
    'SELECT key FROM kv WHERE namespace = ? ORDER BY key',
    [USAGE_WINDOWS_KV]
  );
  const accounts = await deps.store.all('SELECT id, label FROM accounts');
  const swarm = await deps.settings.get('swarm');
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

    const history = await getValue(deps, 'usage-history', String(row.key));
    records.push({
      ...found,
      windows: found.windows.map(window => ({
        ...window,
        history: history?.[window.kind] ?? [],
        thresholds: swarm.usageAlerts?.[found.accountId ?? found.provider]
          ?.thresholds ?? [80, 90, 100],
      })),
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
 * @param {WindowDeps} deps - The store, master key and clock
 * @returns The usage windows service
 */
export const createUsageWindowsService = deps =>
  bindOperations(deps, { record, get, ofOrchestrator, list, checkStale });

/**
 * Warn once per stalled feed while the last observation is still relevant.
 * @param {WindowDeps} deps - Services
 */
const checkStale = async deps => {
  const records = await list(deps);
  const now = deps.clock.now();
  const kv = createKvService(deps);
  for (const source of records) {
    const latest = Math.max(...source.windows.map(w => w.observedAt));
    if (
      latest > now - 60 * MINUTE_MS ||
      !source.windows.some(w => windowActive(w, now))
    ) {
      continue;
    }
    const key = windowsKey(source);
    const previous = await kv.get('usage-stale', key);
    if (previous === latest) {
      continue;
    }
    const claimed = await kv.compareAndSet(
      'usage-stale',
      key,
      previous,
      latest
    );
    if (claimed) {
      await deps.tx.append(
        'alert',
        { kind: 'account', id: source.accountId ?? source.provider },
        {
          kind: 'usage.stale',
          level: 'warn',
          text: `Usage data stale for ${source.provider} ${source.label ?? 'default'}`,
        }
      );
    }
  }
};

/**
 * Keep the last reading per quarter hour, bounded to one week per kind.
 * @param {WindowDeps} deps - Services
 * @param {string} key - Account
 * @param {ObservedWindow[]} windows - Readings
 */
const saveHistory = async (deps, key, windows) => {
  const namespace = 'usage-history';
  const history = await getValue(deps, namespace, key);
  const data = Object.assign(Object.create(null), history);
  for (const { kind, usedPercent, observedAt } of windows) {
    if (usedPercent === null) {
      continue;
    }
    const points = data[kind] ?? [];
    if (points.at(-1)?.at >= observedAt) {
      continue;
    }
    if (
      Math.floor(points.at(-1)?.at / 900000) === Math.floor(observedAt / 900000)
    ) {
      points.pop();
    }
    points.push({ at: observedAt, value: usedPercent });
    data[kind] = points.slice(-672);
  }
  await setValue(deps, { namespace, key, value: data });
};
