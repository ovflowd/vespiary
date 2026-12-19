import { html } from '../../lib/html.mjs';
import { AccountRow } from '../../pages/accounts/account-row.mjs';
import { UsageWindows } from '../usage-windows.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const HOUR = 3_600_000;

/** @type {Meta<typeof UsageWindows>} */
export default {
  title: 'Data/UsageWindows',
  component: UsageWindows,
};

/** @type {StoryObj<typeof UsageWindows>} */
export const Reported = {
  args: {
    windows: [
      {
        kind: 'session',
        usedPercent: 42,
        resetsAt: Date.now() + 3 * HOUR,
        windowMinutes: 300,
        observedAt: Date.now() - 60_000,
      },
      {
        kind: 'weekly',
        usedPercent: 93,
        resetsAt: Date.now() + 50 * HOUR,
        windowMinutes: 10_080,
        observedAt: Date.now() - 60_000,
      },
    ],
  },
};

/** @type {StoryObj<typeof UsageWindows>} */
export const ResetPassed = {
  args: {
    windows: [
      {
        kind: 'session',
        usedPercent: 100,
        resetsAt: Date.now() - HOUR,
        windowMinutes: 300,
        observedAt: Date.now() - 2 * HOUR,
      },
    ],
  },
};

/** @type {StoryObj<typeof UsageWindows>} */
export const NoneReported = { args: { windows: [] } };

/** @type {StoryObj<typeof UsageWindows>} */
export const AccountFreshness = {
  render: () =>
    html`<table>
      <caption>
        Account usage freshness
      </caption>
      <thead>
        <tr>
          ${['Account', 'Provider', 'Credential', 'State', 'Weight', 'Usage limits', 'Last used', 'Actions'].map(label => html`<th scope="col">${label}</th>`)}
        </tr>
      </thead>
      <tbody>
        ${[2, 25, 72, 90].map(
          minutes =>
            html`<${AccountRow}
              account=${{ label: `Account ${minutes}`, id: `acc_${minutes}`, provider: minutes === 90 ? 'perplexity' : 'claude', authKind: minutes === 90 ? 'api_key' : 'cli_login', enabled: true, weight: 1, lastUsedAt: Date.now() - 7200000, usageProbe: { supported: minutes !== 90, interval: 10, error: minutes === 72 ? 'HTTP 429' : undefined } }}
              windows=${minutes === 90 ? [] : [{ kind: 'weekly', usedPercent: 92, observedAt: Date.now() - minutes * 60000, resetsAt: Date.now() + 48 * HOUR, windowMinutes: 10080 }]}
              reload=${() => {}}
              onLogin=${() => {}}
              onReplace=${() => {}}
            />`
        )}
      </tbody>
    </table>`,
};
