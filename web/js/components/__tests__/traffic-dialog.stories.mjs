import { useState } from 'preact/hooks';
import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { CountChart } from '../chart.mjs';
import { TrafficDialog } from '../traffic-dialog.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

const hour = 3600000;
const now = Date.now();
const empty = {
  from: now - 24 * hour,
  intervalMs: hour,
  calls: {},
  requests: {},
};
/**
 * @param {number} n - Scale of this operation
 * @returns {{ series: number[]; total: number; failed: number; timedOut: number; p50Ms: number; p95Ms: number; bytesIn: number; bytesOut: number; lastSeen: number }} The series, a, b and 0.
 */
const counts = n => {
  const series = Array.from({ length: 24 }, (_, i) => ((i * n) % 7) + n);
  return {
    series,
    total: series.reduce((a, b) => a + b, 0),
    failed: 0,
    timedOut: 0,
    p50Ms: 32,
    p95Ms: 142,
    bytesIn: 789 * n,
    bytesOut: 567 * n,
    lastSeen: now,
  };
};
const day = {
  ...empty,
  calls: { health: counts(7), status: counts(4) },
  requests: { 'GET /cluster/info': { ...counts(5), failed: 2, timedOut: 1 } },
};
const traffic = { day, hour: empty, week: day };

/** @type {Meta<typeof TrafficDialog>} */
export default {
  title: 'Tunnel/TrafficDialog',
  component: TrafficDialog,
  subcomponents: { CountChart },
  args: { traffic },
  render: args => {
    const [period, setPeriod] = useState('day');
    return html`<${TrafficDialog}
      ...${args}
      period=${period}
      setPeriod=${setPeriod}
    />`;
  },
};

/** @type {StoryObj<typeof TrafficDialog>} */
export const WithData = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByText('View chart data as a table'));
    const table = canvas.getByRole('table', { name: 'Calls over time' });
    await expect(table).toBeVisible();
    const boxes = canvasElement.querySelectorAll('dialog .table-wrap');
    await expect(boxes).toHaveLength(2);
    for (const box of boxes) {
      await expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth);
    }
  },
};
/** @type {StoryObj<typeof TrafficDialog>} */
export const Errors = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'By operation' }));
    await userEvent.click(canvas.getByRole('button', { name: 'health' }));
    await expect(
      canvas.getByRole('button', { name: 'health' })
    ).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(canvas.getByLabelText('Show only errors'));
    await expect(canvas.getAllByRole('rowheader')).toHaveLength(1);
    await expect(
      canvas.getByRole('rowheader', { name: 'GET /cluster/info' })
    ).toBeVisible();
    await userEvent.type(canvas.getByRole('searchbox'), 'missing');
    await expect(canvas.getByText('No matching calls')).toBeVisible();
    await userEvent.selectOptions(canvas.getByLabelText('Call range'), 'hour');
    await expect(canvas.getByText('No calls in the last hour.')).toBeVisible();
    // One sentence needs no dialog the size of the screen.
    const dialog = canvas.getByRole('dialog');
    if (!matchMedia('(max-width: 42rem)').matches) {
      await expect(dialog.offsetHeight).toBeLessThan(300);
    }
  },
};
/** @type {StoryObj<typeof TrafficDialog>} */
export const Empty = { args: { traffic: { day: empty } } };
/** @type {StoryObj<typeof TrafficDialog>} */
export const Loading = { args: { traffic: undefined } };
/** @type {StoryObj<typeof TrafficDialog>} */
export const Unavailable = {
  args: { error: new Error('Traffic unavailable') },
};
/** @type {StoryObj<typeof TrafficDialog>} */
export const LongPaths = {
  args: {
    traffic: {
      day: {
        ...day,
        requests: Object.fromEntries(
          Array.from({ length: 14 }, (_, i) => [
            `POST /nodes/${'long-identifier'.repeat(10)}/${i}`,
            counts(i + 1),
          ])
        ),
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: '6 more' }));
    const table = within(
      canvas.getByRole('table', { name: 'Calls by operation or path' })
    );
    await expect(table.getAllByRole('rowheader')).toHaveLength(16);
    const dialog = canvas.getByRole('dialog');
    await expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
    if (dialog.clientWidth < 700) {
      return;
    }
    await userEvent.click(canvas.getByRole('button', { name: /Calls ↓/ }));
    await expect(
      canvas.getByRole('columnheader', { name: /Calls ↑/ })
    ).toHaveAttribute('aria-sort', 'ascending');
  },
};
