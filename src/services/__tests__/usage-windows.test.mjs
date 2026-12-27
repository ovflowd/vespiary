/** @import { Account } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { HOUR_MS } from '#core/constants.mjs';
import { createTestServices } from '#test/services.mjs';

import { peakPercent, windowActive } from '../usage-windows.mjs';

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
 * @returns {{ kind: string, usedPercent: number | null, resetsAt: number |
 * null, windowMinutes: number | null, observedAt: number }}
 */
const seen = (kind, usedPercent, extra = {}) => ({
  kind,
  usedPercent,
  resetsAt:
    extra.resetsAt === undefined ? t.clock.now() + HOUR_MS : extra.resetsAt,
  windowMinutes: extra.windowMinutes ?? null,
  observedAt: extra.observedAt ?? t.clock.now(),
});

/**
 * Adds a Codex API key account.
 *
 * @param {string} label
 * @param {number} [weight]
 * @returns {Promise<Account>}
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
  it('keeps the newest observation of each window per account, and lists them with labels', async () => {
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
        ['weekly', 40],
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

  it('hides deactivated accounts from current limits until reactivated', async () => {
    const account = await codexAccount('main');
    const source = { provider: 'codex', accountId: account.id };
    const unreported = await t.services.usageWindows.list({
      includeUnreportedCodex: true,
    });
    assert.deepEqual(
      unreported.find(row => row.accountId === account.id)?.windows,
      []
    );
    await t.services.usageWindows.record({
      ...source,
      windows: [seen('session', 10)],
    });
    await t.services.accounts.update(account.id, { enabled: false });
    const status = await t.services.usageWindows.ofOrchestrator(source);
    const visible = await t.services.usageWindows.list({
      includeUnreportedCodex: true,
    });
    assert.equal(status, null);
    assert.equal(
      visible.some(row => row.accountId === account.id),
      false
    );
    await t.services.accounts.update(account.id, { enabled: true });
    const restored = await t.services.usageWindows.get(source);
    assert.equal(restored?.windows[0]?.usedPercent, 10);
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

  it('tries an account close to its limit last and skips a full one until its reset', async () => {
    const full = await codexAccount('full');
    const high = await codexAccount('high', 1000);
    await codexAccount('fresh');
    await t.services.usageWindows.record({
      provider: 'codex',
      accountId: full.id,
      windows: [seen('weekly', 100)],
    });
    await t.services.usageWindows.record({
      provider: 'codex',
      accountId: high.id,
      windows: [seen('session', 90), seen('weekly', 10)],
    });
    const ranked = await t.services.accounts.candidates('codex');
    assert.deepEqual(
      ranked.map(account => account.label),
      ['fresh', 'high']
    );
    t.clock.advance(HOUR_MS + 1);
    const afterReset = await t.services.accounts.candidates('codex');
    assert.equal(afterReset.length, 3);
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
        ['session', t.clock.now(), t.clock.now() + 5 * HOUR_MS],
        ['weekly', t.clock.now(), t.clock.now() + 8 * 24 * HOUR_MS],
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

  it('raises one alert for a high window whose reset time wavers', async () => {
    const { id } = await codexAccount('main');
    const resetsAt = t.clock.now() + HOUR_MS;
    for (const jitter of [0, 700, -500, 800]) {
      t.clock.advance(60_000);
      await t.services.usageWindows.record({
        provider: 'codex',
        accountId: id,
        windows: [seen('session', 95, { resetsAt: resetsAt + jitter })],
      });
    }
    const alerts = await t.services.eventsLog.recent({ types: ['alert'] });
    assert.deepEqual(
      alerts.map(alert => alert.data.kind),
      ['usage.high']
    );
  });

  it('saves a reading only together with its alert', async () => {
    const { id } = await codexAccount('main');
    const source = { provider: 'codex', accountId: id };
    const reading = { ...source, windows: [seen('session', 95)] };
    await t.store.run(
      `CREATE TRIGGER no_alert BEFORE INSERT ON events WHEN NEW.type = 'alert'
       BEGIN SELECT RAISE(ABORT, 'disk full'); END`
    );
    await assert.rejects(t.services.usageWindows.record(reading), /disk full/);
    const unsaved = await t.services.usageWindows.get(source);
    assert.equal(unsaved, null);
    await t.store.run('DROP TRIGGER no_alert');
    await t.services.usageWindows.record(reading);
    const alerts = await t.services.eventsLog.recent({ types: ['alert'] });
    assert.deepEqual(
      alerts.map(alert => alert.data.kind),
      ['usage.high']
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
  it('counts a window without a reset for its length after it was seen', () => {
    const now = 10 * HOUR_MS;
    const window = {
      kind: 'session',
      usedPercent: 50,
      resetsAt: null,
      windowMinutes: 60,
      observedAt: now - 30 * 60_000,
    };
    assert.equal(windowActive(window, now), true);
    assert.equal(windowActive(window, now + HOUR_MS), false);
    assert.equal(
      windowActive({ ...window, windowMinutes: null }, now + HOUR_MS),
      true
    );
    assert.equal(peakPercent([window], now), 50);
    assert.equal(peakPercent([{ ...window, usedPercent: null }], now), null);
    assert.equal(peakPercent([window], now + HOUR_MS), null);
  });
});
