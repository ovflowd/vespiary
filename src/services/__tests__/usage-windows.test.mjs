import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import {
  mergeUsageWindows,
  peakPercent,
  saveProbeWindows,
  windowActive,
} from '../usage-windows.mjs';

const HOUR = 60 * 60_000;

/** @type {Awaited<ReturnType<typeof createTestServices>>} */
let t;
beforeEach(async () => {
  t = await createTestServices();
});
afterEach(() => t.cleanup());

/**
 * A window seen now.
 *
 * @param {string} kind
 * @param {number | null} usedPercent
 * @param {{ resetsAt?: number | null, observedAt?: number, windowMinutes?: number | null }} [extra]
 */
const seen = (kind, usedPercent, extra = {}) => ({
  kind,
  usedPercent,
  resetsAt:
    extra.resetsAt === undefined ? t.clock.now() + HOUR : extra.resetsAt,
  windowMinutes: extra.windowMinutes ?? null,
  observedAt: extra.observedAt ?? t.clock.now(),
});

/**
 * Adds a Codex API key account.
 *
 * @param {string} label
 * @param {number} [weight]
 */
const codexAccount = (label, weight = 1) => {
  // Accounts created in the same ms list in id order.
  t.clock.advance(1);

  return t.services.accounts.create({
    provider: 'codex',
    label,
    authKind: 'api_key',
    secret: label,
    weight,
  });
};

describe('usage windows service', () => {
  for (const [kind, windowMinutes, periods] of /** @type {const} */ ([
    ['session', 300, 3],
    ['weekly', 10_080, 1],
  ])) {
    it(`ignores an expired full ${kind} report replayed in later periods`, async () => {
      const account = await codexAccount('main');
      const { accounts, usageRefresh, usageWindows } = t.services;
      const stale = seen(kind, 100, { resetsAt: null, windowMinutes });
      const duration = windowMinutes * 60_000;
      for (let period = 1; period <= periods; period++) {
        const start = stale.observedAt + period * duration;
        t.clock.set(start + 60_000);
        const fresh = seen(kind, 5, {
          resetsAt: start + duration,
          windowMinutes,
        });
        await saveProbeWindows(usageRefresh.deps, account, [fresh]);
        const saved = await usageWindows.record({
          provider: account.provider,
          accountId: account.id,
          windows: [stale],
        });
        assert.deepEqual(saved.windows, [fresh]);
        const free = await accounts.candidates(account.provider);
        assert.equal(free[0]?.id, account.id);
      }
    });
  }

  it('keeps a full weekly limit through 1000 distinct session resets', async () => {
    const account = await codexAccount('main');
    const { usageRefresh, usageWindows, accounts } = t.services;
    const firstSession = t.clock.now() + HOUR + 1000;
    const reset = t.clock.now() + 7 * 24 * HOUR;
    await saveProbeWindows(usageRefresh.deps, account, [
      seen('weekly', 100, { resetsAt: reset }),
    ]);
    for (let count = 1; count <= 1000; count++) {
      t.clock.advance(1000);
      const session = seen('session', 10);
      await saveProbeWindows(usageRefresh.deps, account, [
        seen('weekly', 5, { resetsAt: reset }),
        session,
      ]);
      if ([15, 16, 100, 1000].includes(count)) {
        const saved = await usageWindows.get({
          provider: account.provider,
          accountId: account.id,
        });
        const current = await accounts.get(account.id);
        assert.equal(current.cooldownUntil, reset, String(count));
        assert.deepEqual(
          saved?.windows.map(w => [w.kind, w.usedPercent, w.resetsAt]),
          [
            ['session', 10, firstSession],
            ...(count > 301 ? [['session', 10, firstSession + 301000]] : []),
            ['weekly', 100, reset],
          ]
        );
      }
    }
  });

  it('retains all active limits even beyond the report and period caps', async () => {
    const account = await codexAccount('main');
    const { usageRefresh, usageWindows, accounts } = t.services;
    const limits = Array.from({ length: 17 }, (_, index) =>
      seen('weekly', 100, { resetsAt: t.clock.now() + (index + 1) * HOUR })
    );
    await saveProbeWindows(usageRefresh.deps, account, limits);
    const saved = await usageWindows.get({
      provider: account.provider,
      accountId: account.id,
    });
    const current = await accounts.get(account.id);
    assert.deepEqual(saved?.windows, limits);
    assert.equal(current.cooldownUntil, t.clock.now() + 17 * HOUR);
  });

  it('merges jitter within five minutes and retains distinct periods', () => {
    const now = t.clock.now();
    const first = seen('weekly', 100);
    const later = seen('weekly', 5, { resetsAt: now + HOUR + 300000 });
    const next = seen('weekly', 30, { resetsAt: now + 2 * HOUR });
    const low = seen('weekly', 10, { resetsAt: now + 3 * HOUR });
    assert.deepEqual(
      mergeUsageWindows([first], [low, later, next], now, true),
      [first, next]
    );
  });

  it('anchors alternating job and probe readings even when the peak changes', async () => {
    const account = await codexAccount('main');
    const { usageWindows, usageRefresh } = t.services;
    const source = { provider: account.provider, accountId: account.id };
    const reset = t.clock.now() + HOUR;
    await usageWindows.record({ ...source, windows: [seen('weekly', 70)] });
    t.clock.advance(4 * 60_000);
    await saveProbeWindows(usageRefresh.deps, account, [seen('weekly', 100)]);
    t.clock.advance(60_000);
    await usageWindows.record({ ...source, windows: [seen('weekly', 5)] });
    t.clock.advance(60_000);
    const next = seen('weekly', 10);
    await saveProbeWindows(usageRefresh.deps, account, [next]);
    const saved = await usageWindows.get(source);
    assert.deepEqual(
      saved?.windows.map(w => [w.usedPercent, w.resetsAt]),
      [
        [100, reset],
        [10, next.resetsAt],
      ]
    );
    const limited = await t.services.accounts.get(account.id);
    assert.equal(limited.cooldownUntil, reset);
  });

  it('keeps the peak of each period per account, and lists them with labels', async () => {
    const account = await codexAccount('main');
    await t.services.usageWindows.record({
      provider: 'codex',
      accountId: account.id,
      windows: [seen('session', 10), seen('weekly', 40)],
    });
    t.clock.advance(1000);
    await t.services.usageWindows.record({
      provider: 'codex',
      accountId: account.id,
      windows: [
        seen('session', 25),
        seen('weekly', 99, { observedAt: t.clock.now() - 60_000 }),
      ],
    });
    await t.services.usageWindows.record({
      provider: 'claude',
      accountId: null,
      windows: [seen('session', 5)],
    });
    const record = await t.services.usageWindows.get({
      provider: 'codex',
      accountId: account.id,
    });
    assert.deepEqual(
      record?.windows.map(window => [window.kind, window.usedPercent]),
      [
        ['session', 25],
        ['weekly', 99],
      ]
    );
    const listed = await t.services.usageWindows.list();
    assert.deepEqual(
      listed.map(entry => [entry.provider, entry.accountId, entry.label]),
      [
        ['claude', null, null],
        ['codex', account.id, 'main'],
      ]
    );
  });

  it('rejects malformed windows', async () => {
    await assert.rejects(
      t.services.usageWindows.record({
        provider: 'codex',
        accountId: null,
        windows: [{ ...seen('session', 5), kind: 'Bad Kind' }],
      }),
      { code: 'E_INVALID' }
    );
  });

  it("forgets an account's windows when it is removed or its credential changes", async () => {
    const account = await codexAccount('main');
    const source = { provider: 'codex', accountId: account.id };
    await t.services.usageWindows.record({
      ...source,
      windows: [seen('session', 10)],
    });
    await t.services.accounts.update(account.id, { secret: 'other' });
    const afterSecret = await t.services.usageWindows.get(source);
    assert.equal(afterSecret, null);
    await t.services.usageWindows.record({
      ...source,
      windows: [seen('session', 10)],
    });
    await t.services.accounts.update(account.id, { weight: 2 });
    const kept = await t.services.usageWindows.get(source);
    assert.equal(kept?.windows.length, 1);
    await t.services.accounts.remove(account.id);
    const gone = await t.services.usageWindows.get(source);
    assert.equal(gone, null);
  });

  it('prefers the account with the most headroom and skips a full one until its reset', async () => {
    const full = await codexAccount('full');
    const busy = await codexAccount('busy');
    const fresh = await codexAccount('fresh');
    const heavy = await codexAccount('heavy', 2);
    await t.services.accounts.markUsed(fresh.id);
    await t.services.usageWindows.record({
      provider: 'codex',
      accountId: full.id,
      windows: [seen('weekly', 100)],
    });
    await t.services.usageWindows.record({
      provider: 'codex',
      accountId: busy.id,
      windows: [seen('session', 85), seen('weekly', 10)],
    });
    await t.services.usageWindows.record({
      provider: 'codex',
      accountId: heavy.id,
      windows: [seen('session', 90)],
    });
    const ranked = await t.services.accounts.candidates('codex');
    assert.deepEqual(
      ranked.map(account => account.label),
      ['heavy', 'fresh', 'busy']
    );
    t.clock.advance(HOUR + 1);
    const afterReset = await t.services.accounts.candidates('codex');
    assert.deepEqual(
      afterReset.map(account => account.label),
      ['heavy', 'full', 'busy', 'fresh']
    );
  });
  it('bounds a forged far-future observation so it pins no account and later real ones replace it', async () => {
    const forged = await codexAccount('forged');
    const source = { provider: 'codex', accountId: forged.id };
    await t.services.usageWindows.record({
      ...source,
      windows: [
        seen('session', 100, {
          observedAt: Number.MAX_SAFE_INTEGER,
          resetsAt: Number.MAX_SAFE_INTEGER,
          windowMinutes: 300,
        }),
        seen('weekly', 100, {
          observedAt: Number.MAX_SAFE_INTEGER,
          resetsAt: Number.MAX_SAFE_INTEGER,
        }),
      ],
    });
    const bounded = await t.services.usageWindows.get(source);
    assert.deepEqual(
      bounded?.windows.map(window => [
        window.kind,
        window.observedAt,
        window.resetsAt,
      ]),
      [
        ['session', t.clock.now(), t.clock.now() + 5 * HOUR],
        ['weekly', t.clock.now(), t.clock.now() + 8 * 24 * HOUR],
      ]
    );

    t.clock.advance(1000);
    await t.services.usageWindows.record({
      ...source,
      windows: [seen('session', 20), seen('weekly', 30)],
    });
    const ranked = await t.services.accounts.candidates('codex');
    assert.deepEqual(
      ranked.map(account => account.label),
      ['forged']
    );
  });

  it('keeps a full per-model window from taking the whole account out', async () => {
    const account = await codexAccount('opus-heavy');
    await t.services.usageWindows.record({
      provider: 'codex',
      accountId: account.id,
      windows: [seen('weekly_opus', 100), seen('weekly', 40)],
    });
    const ranked = await t.services.accounts.candidates('codex');
    assert.deepEqual(
      ranked.map(candidate => candidate.label),
      ['opus-heavy']
    );
  });
});

describe('usage window helpers', () => {
  it('drops a passive report at its fallback deadline', () => {
    const full = seen('session', 100, { resetsAt: null });
    const deadline = full.observedAt + 5 * HOUR;
    assert.deepEqual(mergeUsageWindows([], [full], deadline, false), []);
  });

  it('retains unknown quota kinds until their own reset', () => {
    const now = t.clock.now();
    const custom = seen('custom', 100);
    const weekly = seen('weekly', 20, { resetsAt: now + 2 * HOUR });
    const merged = mergeUsageWindows(
      [custom],
      [weekly, seen('custom', 5), seen('expired', 100, { resetsAt: now })],
      now,
      true
    );
    assert.deepEqual(merged, [custom, weekly]);
    assert.deepEqual(mergeUsageWindows(merged, [], now + HOUR, true), [weekly]);
    assert.deepEqual(mergeUsageWindows(merged, [], now + 2 * HOUR, true), []);
  });

  it('counts a window without a reset for its length after it was seen', () => {
    const now = 10 * HOUR;
    const window = {
      kind: 'session',
      usedPercent: 50,
      resetsAt: null,
      windowMinutes: 60,
      observedAt: now - 30 * 60_000,
    };
    assert.equal(windowActive(window, now), true);
    assert.equal(windowActive(window, now + HOUR), false);
    assert.equal(
      windowActive({ ...window, windowMinutes: null }, now + HOUR),
      true
    );
    assert.equal(peakPercent([window], now), 50);
    assert.equal(peakPercent([{ ...window, usedPercent: null }], now), null);
    assert.equal(peakPercent([window], now + HOUR), null);
  });
});
