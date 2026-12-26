import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { parseClaudeLine } from '../claude/parser.mjs';
import {
  claudeRateLimitWindow,
  claudeStatusLineWindows,
} from '../claude/usage-windows.mjs';
import { createCodexAdapter } from '../codex/index.mjs';
import { readCodexWindows } from '../codex/rollouts.mjs';
import { codexRateLimitWindows } from '../codex/usage-windows.mjs';
import { newestWindows, readWrittenWindows } from '../usage-windows.mjs';

const NOW = Date.UTC(2026, 11, 17, 10, 0);
const RESET_SECONDS = Math.floor(NOW / 1000) + 3600;

/**
 * A Codex `token_count` line as its session logs hold it.
 *
 * @param {string} timestamp
 * @param {unknown} rateLimits
 * @returns {string}
 */
const tokenCount = (timestamp, rateLimits) =>
  JSON.stringify({
    timestamp,
    type: 'event_msg',
    payload: { type: 'token_count', info: null, rate_limits: rateLimits },
  });

describe('Claude Code usage windows', () => {
  it('ignores inherited property names as window kinds', () => {
    assert.deepEqual(
      [
        claudeRateLimitWindow({ rateLimitType: 'constructor' }),
        claudeStatusLineWindows({ toString: { used_percentage: 10 } }),
      ],
      [null, []]
    );
  });

  it('ignores boolean Claude usage and reset values', () => {
    assert.deepEqual(
      claudeRateLimitWindow({
        rateLimitType: 'five_hour',
        utilization: false,
        resetsAt: true,
      }),
      {
        kind: 'session',
        usedPercent: null,
        resetsAt: null,
        windowMinutes: 300,
      }
    );
  });

  it('reads a rate_limit_event from the stream', () => {
    const event = parseClaudeLine(
      JSON.stringify({
        type: 'rate_limit_event',
        rate_limit_info: {
          status: 'allowed_warning',
          rateLimitType: 'seven_day',
          utilization: 0.8125,
          resetsAt: RESET_SECONDS,
        },
        session_id: 's-1',
      })
    );
    assert.deepEqual(event, {
      type: 'limits',
      windows: [
        {
          kind: 'weekly',
          usedPercent: 81.25,
          resetsAt: RESET_SECONDS * 1000,
          windowMinutes: 10_080,
        },
      ],
    });
  });

  it('counts a refused window without a utilization as full and skips overage', () => {
    assert.deepEqual(
      claudeRateLimitWindow({ status: 'rejected', rateLimitType: 'five_hour' }),
      {
        kind: 'session',
        usedPercent: 100,
        resetsAt: null,
        windowMinutes: 300,
      }
    );
    assert.equal(
      claudeRateLimitWindow({ status: 'allowed', rateLimitType: 'overage' }),
      null
    );
    assert.equal(
      claudeRateLimitWindow({
        status: 'rejected',
        rateLimitType: 'five_hour',
        overageStatus: 'allowed',
      })?.usedPercent,
      null
    );
    assert.equal(
      parseClaudeLine('{"type":"rate_limit_event","rate_limit_info":"x"}'),
      null
    );
  });

  it("reads the status line's rate_limits", () => {
    assert.deepEqual(
      claudeStatusLineWindows({
        five_hour: { used_percentage: 23.5, resets_at: RESET_SECONDS },
        seven_day: { used_percentage: 41 },
        unknown: { used_percentage: 1 },
      }),
      [
        {
          kind: 'session',
          usedPercent: 23.5,
          resetsAt: RESET_SECONDS * 1000,
          windowMinutes: 300,
        },
        {
          kind: 'weekly',
          usedPercent: 41,
          resetsAt: null,
          windowMinutes: 10_080,
        },
      ]
    );
    assert.deepEqual(claudeStatusLineWindows(null), []);
  });
});

describe('Codex usage windows', () => {
  it('keeps a null Codex reset unknown and accepts zero seconds', () => {
    assert.deepEqual(
      codexRateLimitWindows(
        {
          primary: { used_percent: 5, resets_in_seconds: null },
          secondary: { used_percent: 15, resets_in_seconds: 0 },
        },
        NOW
      ).map(window => window.resetsAt),
      [null, NOW]
    );
  });

  it('ignores boolean Codex usage, reset and window length values', () => {
    assert.deepEqual(
      codexRateLimitWindows(
        {
          primary: { used_percent: true },
          secondary: {
            used_percent: 15,
            window_minutes: true,
            resets_in_seconds: false,
          },
        },
        NOW
      ),
      [
        {
          kind: 'weekly',
          usedPercent: 15,
          resetsAt: null,
          windowMinutes: null,
        },
      ]
    );
  });

  it('names the slots by their length, and reads both reset forms', () => {
    assert.deepEqual(
      codexRateLimitWindows(
        {
          primary: {
            used_percent: 12.5,
            window_minutes: 300,
            resets_at: RESET_SECONDS,
          },
          secondary: {
            used_percent: 40,
            window_minutes: 10_080,
            resets_in_seconds: 120,
          },
        },
        NOW
      ),
      [
        {
          kind: 'session',
          usedPercent: 12.5,
          resetsAt: RESET_SECONDS * 1000,
          windowMinutes: 300,
        },
        {
          kind: 'weekly',
          usedPercent: 40,
          resetsAt: NOW + 120_000,
          windowMinutes: 10_080,
        },
      ]
    );
  });

  it('falls back to the slot without a length and skips slots without a percentage', () => {
    assert.deepEqual(
      codexRateLimitWindows(
        { primary: { used_percent: 1 }, secondary: { window_minutes: 9 } },
        NOW
      ).map(window => window.kind),
      ['session']
    );
    assert.deepEqual(
      codexRateLimitWindows(
        { secondary: { used_percent: 1, window_minutes: 2880 } },
        NOW
      ).map(window => window.kind),
      ['secondary']
    );
    assert.deepEqual(codexRateLimitWindows('nope', NOW), []);
  });

  it('reads the last token_count of the newest session log under CODEX_HOME', async t => {
    const home = await mkdtemp(join(tmpdir(), 'vespiary-codex-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const older = join(home, 'sessions', '2026', '12', '16');
    const newer = join(home, 'sessions', '2026', '12', '17');
    await mkdir(older, { recursive: true });
    await mkdir(newer, { recursive: true });
    const old = join(older, 'rollout-2026-12-16T09-00-00-a.jsonl');
    await writeFile(
      old,
      `${tokenCount('2026-12-16T09:00:00.000Z', { primary: { used_percent: 90 } })}\n`
    );
    const current = join(newer, 'rollout-2026-12-17T09-00-00-b.jsonl');
    await writeFile(
      current,
      [
        tokenCount('2026-12-17T09:00:00.000Z', {
          primary: { used_percent: 5 },
        }),
        tokenCount('2026-12-17T09:30:00.000Z', {
          primary: { used_percent: 7, window_minutes: 300 },
          secondary: { used_percent: 30, window_minutes: 10_080 },
        }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'other' } }),
        'not json',
        '',
      ].join('\n')
    );
    // The older day's log was written last: it wins over the newer name.
    await utimes(old, new Date(NOW - 60_000), new Date(NOW - 60_000));
    await utimes(current, new Date(NOW - 120_000), new Date(NOW - 120_000));
    const fromOld = await readCodexWindows(home);
    assert.deepEqual(
      fromOld.map(window => [window.kind, window.usedPercent]),
      [['session', 90]]
    );

    await utimes(current, new Date(NOW), new Date(NOW));
    const windows = await readCodexWindows(home);
    const at = Date.parse('2026-12-17T09:30:00.000Z');
    assert.deepEqual(
      windows.map(window => [
        window.kind,
        window.usedPercent,
        window.observedAt,
      ]),
      [
        ['session', 7, at],
        ['weekly', 30, at],
      ]
    );

    const adapter = createCodexAdapter();
    const read = await readWrittenWindows(adapter, { CODEX_HOME: home });
    assert.equal(read.length, 2);
    const viaHome = await readWrittenWindows(adapter, { HOME: '/nonexistent' });
    assert.deepEqual(viaHome, []);
    const none = await readCodexWindows(join(home, 'missing'));
    assert.deepEqual(none, []);
  });

  it('reads nothing for adapters without written windows or when reading fails', async () => {
    const none = await readWrittenWindows(null, {});
    assert.deepEqual(none, []);
    const failing = await readWrittenWindows(
      {
        readUsageWindows: () => Promise.reject(new Error('EACCES')),
      },
      {}
    );
    assert.deepEqual(failing, []);
  });
});

/**
 * @param {string} kind
 * @param {number | null} usedPercent
 * @param {number} observedAt
 * @returns {{ kind: string;
 * usedPercent: number | null;
 * resetsAt: null;
 * windowMinutes: null;
 * observedAt: number;
 * }}
 */
const window = (kind, usedPercent, observedAt) => ({
  kind,
  usedPercent,
  resetsAt: null,
  windowMinutes: null,
  observedAt,
});

describe('newestWindows', () => {
  it('keeps the newest observation of each kind', () => {
    assert.deepEqual(
      newestWindows(
        [window('weekly', 10, 5), window('session', 50, 5)],
        [window('session', 20, 6), window('weekly', 99, 1)]
      ),
      [window('session', 20, 6), window('weekly', 10, 5)]
    );
  });

  it('keeps the known percentage when a newer report of the same window has none', () => {
    const known = { ...window('session', 85, 5), resetsAt: NOW };
    assert.deepEqual(
      newestWindows(
        [known],
        [{ ...window('session', null, 6), resetsAt: NOW }]
      ),
      [{ ...window('session', 85, 6), resetsAt: NOW }]
    );
    assert.deepEqual(newestWindows([known], [window('session', null, 6)]), [
      { ...window('session', 85, 6), resetsAt: NOW },
    ]);
    const next = {
      ...window('session', null, 6),
      resetsAt: NOW + 5 * 3_600_000,
    };
    assert.deepEqual(newestWindows([known], [next]), [next]);
  });
});
