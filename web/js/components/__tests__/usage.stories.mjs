import { expect, spyOn } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { location } from '../../lib/router.mjs';
import { UsagePage } from '../../pages/usage.mjs';
import layout from './story-layout.module.css';
import { expectTableFits } from './table-fits.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof UsagePage>} */
export default {
  title: 'Pages/Usage',
  component: UsagePage,
};

/** @param {string} key - Group
 * @param {number} scale - How much of it
 * @returns {{ key: string; inputTokens: number; outputTokens: number; reasoningTokens: number; cacheReadTokens: number; cacheWriteTokens: number; records: number; subscriptionRecords: number; estimatedCostUsd: number }} The key, scale, scale and scale.
 */
const row = (key, scale) => ({
  key,
  inputTokens: 400_000 * scale,
  outputTokens: 90_000 * scale,
  reasoningTokens: 10_000 * scale,
  cacheReadTokens: 160_000_000 * scale,
  cacheWriteTokens: 900_000,
  records: 3,
  subscriptionRecords: 3,
  estimatedCostUsd: 12.5 * scale,
});

/** Providers by name, with their share, and lines that cache reads do not
 * flatten.
 *
 * @type {StoryObj<typeof UsagePage>}
 */
export const Providers = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path => {
      if (path.startsWith('/usage/limits')) {
        return { limits: [] };
      }
      return path.includes('by=day')
        ? { rows: [17, 18, 19, 20].map(day => row(`2026-12-${day}`, day % 3)) }
        : { rows: [row('claude', 3), row('codex', 1)], totals: row('', 4) };
    });
    return () => get.mockRestore();
  },
  play: async ({ canvas, canvasElement }) => {
    const claude = await canvas.findByText('Claude Code');
    await expect(claude).toBeVisible();
    await expect(canvas.getByText('OpenAI Codex')).toBeVisible();
    await expect(canvas.getByText('75%')).toBeVisible();
    await expect(
      canvas.getByRole('progressbar', {
        name: 'Share of Claude Code in all tokens',
      })
    ).toBeVisible();
    const cache = await canvas.findByRole('button', { name: 'Cache read' });
    await expect(cache).toHaveAttribute('aria-pressed', 'false');
    await expectTableFits(canvasElement);
  },
};

/** The table beside the sidebar of a small laptop, with its cost in view.
 *
 * @type {StoryObj<typeof UsagePage>}
 */
export const SmallLaptop = {
  beforeEach: Providers.beforeEach,
  render: () => html`<div class=${layout.overviewFrame}><${UsagePage} /></div>`,
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByText('Claude Code');
    await expectTableFits(canvasElement);
  },
};

const HOUR = 3_600_000;
/** @param {string} label - Account
 * @param {string} provider - Its provider
 * @returns {{ label: string; provider: string; windows: { kind: string; windowMinutes: number; usedPercent: number; resetsAt: number; observedAt: number }[] }} The label, provider, kind and kind.
 */
const limit = (label, provider) => ({
  label,
  provider,
  windows: ['session', 'weekly'].map((kind, index) => ({
    kind,
    windowMinutes: index ? 10080 : 300,
    usedPercent: index ? 63 : 18,
    resetsAt: Date.now() + (index ? 70 : 2) * HOUR,
    observedAt: Date.now() - HOUR / 6,
  })),
});

/** The windows of each account stay readable on a phone.
 *
 * @type {StoryObj<typeof UsagePage>}
 */
export const Limits = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path.startsWith('/usage/limits')
        ? {
            limits: [
              limit('team', 'claude'),
              limit('support-desk', 'codex'),
              {
                label: 'Night shift',
                provider: 'codex',
                windows: limit('Night shift', 'codex').windows.map(window => ({
                  ...window,
                  observedAt: Date.now() - 24 * HOUR,
                })),
              },
            ],
          }
        : { rows: [], totals: row('', 0) }
    );
    return () => get.mockRestore();
  },
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByText('team');
    await expect(
      canvas.getByText(/No recent reading from Codex/)
    ).toBeVisible();
    for (const line of canvasElement.querySelectorAll('.meter-head')) {
      const [name, value] = [...line.children].map(part =>
        part.getBoundingClientRect()
      );
      await expect(value.left - name.right).toBeGreaterThan(4);
      await expect(value.height).toBeLessThan(1.5 * name.height);
    }
    await expectTableFits(canvasElement);
  },
};

/** @type {StoryObj<typeof UsagePage>} */
export const FirstFixes = {
  beforeEach: () => {
    const route = location.value;
    location.value = { ...route, query: new URLSearchParams('by=fix') };
    const get = spyOn(api, 'get').mockImplementation(async path => {
      if (path.startsWith('/usage/limits')) {
        return { limits: [] };
      }
      if (path.includes('by=day')) {
        return { rows: [] };
      }
      return {
        rows: [
          {
            ...row('demo / provider:model', 1),
            attempts: 5,
            passed: 3,
            durationMs: 312_000,
          },
        ],
        totals: row('', 2),
      };
    });
    return () => {
      get.mockRestore();
      location.value = route;
    };
  },
  play: async ({ canvas, canvasElement }) => {
    const result = await canvas.findByText(/3 of 5 passed on the first try/);
    await expect(result).toBeVisible();
    await expectTableFits(canvasElement);
  },
};

/** Numbers the server answered from memory, said with their time.
 *
 * @type {StoryObj<typeof UsagePage>}
 */
export const FromMemory = {
  beforeEach: () => {
    const asOf = Date.now() - 120_000;
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path.startsWith('/usage/limits')
        ? { limits: [] }
        : { rows: [row('claude', 3)], totals: row('', 3), asOf }
    );
    return () => get.mockRestore();
  },
  play: async ({ canvas }) => {
    const [first] = await canvas.findAllByText(/^As of /);
    await expect(first).toBeVisible();
  },
};
