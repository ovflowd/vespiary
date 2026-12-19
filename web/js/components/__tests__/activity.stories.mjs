import { expect, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { connection } from '../../lib/live.mjs';
import { Activity } from '../../pages/overview/activity.mjs';
import { Marker } from '../timeline.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { LiveEvent } from '../../types.d.ts' */

const now = Date.now();

/**
 * A job event with enough text to exercise narrow cards.
 * @param {number} id - Event number
 * @returns {LiveEvent} Story event
 */
const job = id => ({
  id,
  at: now - Math.max(0, 31 - id) * 60_000,
  type: id % 2 ? 'job.succeeded' : 'job.started',
  nodeId: 'demo',
  subject: { kind: 'job', id: String(id) },
  data: {
    title: `Update invoice ${id} and verify the customer billing address`,
  },
});
const events = Array.from({ length: 30 }, (_, i) => job(30 - i));

/** @type {Set<(event:LiveEvent)=>void>} */
const listeners = new Set();

/**
 * Deliver the next event to the mounted card.
 * @param {number} id - Event id
 */
const emit = id => {
  for (const fn of listeners) {
    fn(job(id));
  }
};

/** @type {Meta<typeof Activity>} */
export default {
  title: 'Data/LiveActivity',
  component: Activity,
  subcomponents: { Marker },
  args: {
    state: 'open',
    limit: 25,
    read: async limit => events.slice(0, limit),
    listen: (_, fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  },
};

/** @type {StoryObj<typeof Activity>} */
export const Empty = {
  args: { read: async () => [] },
  play: async ({ canvas }) => {
    await canvas.findByText('No activity yet');
  },
};

/** @type {StoryObj<typeof Activity>} */
export const SteadyStream = {
  play: async ({ canvas }) => {
    await canvas.findByText(/Update invoice 30 /);
    const body = canvas.getByRole('region', { name: 'Activity history' });
    const height = body.clientHeight;
    await expect(body.scrollHeight).toBeGreaterThan(height);
    await expect(body.scrollWidth).toBe(body.clientWidth);
    for (let id = 31; id <= 5030; id++) {
      emit(id);
      if (id % 500 === 30) {
        await canvas.findByText(new RegExp(`Update invoice ${id} `));
        await expect(canvas.getAllByRole('listitem')).toHaveLength(25);
      }
    }
    await expect(body.clientHeight).toBe(height);
    await expect(canvas.getAllByRole('listitem').at(-1)).toHaveTextContent(
      'Update invoice 5006 '
    );
    await expect(canvas.getByText('View all')).toHaveAttribute(
      'href',
      '#/logs'
    );
  },
};

/** @type {StoryObj<typeof Activity>} */
export const Scrolled = {
  play: async ({ canvas }) => {
    const row = await canvas.findByText(/Update invoice 24 /);
    const body = canvas.getByRole('region', { name: 'Activity history' });
    body.scrollTop = 150;
    const top = row.getBoundingClientRect().top;
    emit(31);
    const pill = await canvas.findByRole('button', { name: '1 new' });
    await expect(row.getBoundingClientRect().top).toBe(top);
    await userEvent.click(pill);
    await expect(body.scrollTop).toBe(0);
    await expect(pill).not.toBeInTheDocument();
  },
};

/** @type {StoryObj<typeof Activity>} */
export const BurstCollapse = {
  args: {
    read: async () =>
      events
        .slice(0, 12)
        .map(event => ({ ...event, type: 'job.succeeded', at: now })),
  },
  play: async ({ canvas }) => {
    await canvas.findByText('12 jobs finished');
    await expect(canvas.getAllByRole('listitem')).toHaveLength(1);
  },
};

/** @type {StoryObj<typeof Activity>} */
export const ReducedMotion = {
  decorators: [story => html`<div data-motion="reduce">${story()}</div>`],
  play: async ({ canvas }) => {
    await canvas.findByText(/Update invoice 30 /);
    emit(31);
    const link = await canvas.findByText(/Update invoice 31 /);
    await expect(
      getComputedStyle(/** @type {HTMLElement} */ (link.parentElement))
        .animationName
    ).toBe('none');
  },
};

/** @type {StoryObj<typeof Activity>} */
export const Offline = {
  args: { state: 'offline' },
  play: async ({ canvas }) => {
    await canvas.findByText('Reconnecting…');
  },
};

/** @type {StoryObj<typeof Activity>} */
export const Reconnected = {
  beforeEach: () => {
    const previous = connection.value;
    connection.value = 'offline';
    return () => {
      connection.value = previous;
    };
  },
  args: {
    state: undefined,
    limit: 10,
    read: async limit => {
      if (connection.value !== 'open') {
        return events.slice(0, limit);
      }
      emit(32);
      emit(33);
      return [job(32), job(31)];
    },
  },
  play: async ({ canvas }) => {
    await canvas.findByText(/Update invoice 30 /);
    await expect(canvas.getAllByRole('listitem')).toHaveLength(10);
    connection.value = 'open';
    await canvas.findByText(/Update invoice 31 /);
    const rows = canvas.getAllByRole('listitem');
    await expect(rows).toHaveLength(3);
    await expect(rows[0]).toHaveTextContent('Update invoice 33 ');
    await expect(rows[1]).toHaveTextContent('Update invoice 32 ');
  },
};
