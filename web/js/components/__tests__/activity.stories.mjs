import { expect, userEvent, waitFor } from 'storybook/test';

import { Activity } from '../../pages/overview/activity.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { LiveEvent } from '../../types.d.ts' */

const now = Date.now();

/**
 * A finished job with enough text to exercise narrow cards.
 * @param {number} id - Event number
 * @returns {LiveEvent} Story event
 */
const job = id => ({
  id,
  at: now - (31 - id) * 60_000,
  type: 'job.succeeded',
  nodeId: 'demo',
  subject: { kind: 'job', id: String(id) },
  data: {
    title: `Update invoice ${id} and verify the customer billing address`,
  },
});
const events = Array.from({ length: 30 }, (_, i) => job(30 - i));

/** @type {Meta<typeof Activity>} */
export default {
  title: 'Data/LiveActivity',
  component: Activity,
  args: { read: async () => ({ events, next: null }) },
};

/** @type {StoryObj<typeof Activity>} */
export const Empty = {
  args: { read: async () => ({ events: [], next: null }) },
  play: async ({ canvas }) => {
    await canvas.findByText('No activity yet');
  },
};

/** @type {StoryObj<typeof Activity>} */
export const ManyEvents = {
  args: {
    read: async cursor =>
      cursor
        ? { events: [job(1)], next: null }
        : { events: events.slice(0, -1), next: '2' },
  },
  play: async ({ canvas }) => {
    await canvas.findByText('Load older');
    const body = canvas.getByRole('region', { name: 'Activity history' });
    await expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
    await expect(body.scrollWidth).toBe(body.clientWidth);
    body.scrollTop = body.scrollHeight;
    await canvas.findByText('No older events');
    await canvas.findByText(job(1).data.title, { selector: 'a' });
    body.scrollTop = 0;
  },
};

/** @type {Set<(event:LiveEvent)=>void>} */
const listeners = new Set();

/** @type {StoryObj<typeof Activity>} */
export const Scrolled = {
  args: {
    listen: (_, fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  },
  play: async ({ canvas }) => {
    const row = await canvas.findByText(events[6]?.data.title, {
      selector: 'a',
    });
    const body = canvas.getByRole('region', { name: 'Activity history' });
    body.scrollTop = 150;
    const top = row.getBoundingClientRect().top;
    for (const fn of listeners) {
      fn(job(31));
    }
    const pill = await canvas.findByRole('button', { name: '1 new' });
    await expect(row.getBoundingClientRect().top).toBe(top);
    await userEvent.click(pill);
    await canvas.findByText(job(31).data.title, { selector: 'a' });
    await expect(body.scrollTop).toBe(0);
    await expect(pill).not.toBeInTheDocument();
    body.scrollTop = 150;
    for (const fn of listeners) {
      fn(job(32));
    }
    await canvas.findByRole('button', { name: '1 new' });
  },
};

/** @type {StoryObj<typeof Activity>} */
export const LoadingOlder = {
  args: {
    read: async (cursor, signal) =>
      cursor
        ? new Promise((_resolve, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason))
          )
        : { events, next: '1' },
  },
  play: async ({ canvas }) => {
    await canvas.findByText('Load older');
    const body = canvas.getByRole('region', { name: 'Activity history' });
    body.scrollTop = body.scrollHeight;
    await waitFor(() => expect(body.querySelector('.sk-line')).not.toBeNull());
    body.scrollTop = body.scrollHeight;
  },
};
