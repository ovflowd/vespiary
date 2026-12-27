import { expect, spyOn, userEvent } from 'storybook/test';

import { api } from '../../lib/api.mjs';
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
    await canvas.findByText('No activity yet.');
  },
};

/** @type {StoryObj<typeof Activity>} */
export const SteadyStream = {
  play: async ({ canvas }) => {
    await canvas.findByText(/Update invoice 30 /);
    const body = canvas.getByRole('table', { name: 'Latest events' });
    const height = body.clientHeight;
    await expect(body.scrollHeight).toBe(height);
    await expect(body.scrollWidth).toBe(body.clientWidth);
    for (let id = 31; id <= 5030; id++) {
      emit(id);
      if (id % 500 === 30) {
        await canvas.findByText(new RegExp(`Update invoice ${id} `));
        await expect(canvas.getAllByRole('row').slice(1)).toHaveLength(8);
      }
    }
    await expect(body.clientHeight).toBe(height);
    await expect(canvas.getAllByRole('row').slice(1).at(-1)).toHaveTextContent(
      'Update invoice 5023 '
    );
    await expect(canvas.getByText('View all activity')).toHaveAttribute(
      'href',
      '#/logs'
    );
  },
};

const untitled = 'j_0000000000000000000001';

/** Later events carry no title, and the first one may be out of the feed.
 * @type {StoryObj<typeof Activity>} */
export const TitlesById = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      jobs: [{ id: untitled, title: 'Speed up the package build' }],
    });
    return () => get.mockRestore();
  },
  args: {
    read: async () => [
      {
        ...job(30),
        type: 'job.requeued',
        subject: { kind: 'job', id: untitled },
        data: { by: 'token:orchestrator', reason: 'resume' },
      },
      {
        ...job(29),
        subject: { kind: 'job', id: 'j_0000000000000000000002' },
        data: {},
      },
    ],
  },
  play: async ({ canvas, canvasElement }) => {
    const title = await canvas.findByText('Speed up the package build');
    await expect(title.closest('a')).toHaveAccessibleDescription(
      'Resumed by the orchestrator'
    );
    await expect(canvas.getByText('A job')).toBeVisible();
    await expect(canvasElement.innerText).not.toContain('j_0');
  },
};

/** @type {StoryObj<typeof Activity>} */
export const RowLink = {
  play: async ({ canvas }) => {
    const title = await canvas.findByText(/Update invoice 30 /);
    const link = title.closest('a');
    await expect(link).toHaveAttribute('href', '#/jobs/30');
    await expect(link?.closest('tr')?.querySelector('time')).toBeTruthy();
    if (link) {
      await expect(getComputedStyle(link).textDecorationLine).toBe('none');
      link.focus();
      await expect(getComputedStyle(link).textDecorationLine).toBe('underline');
    }
  },
};
/** @type {StoryObj<typeof Activity>} */
export const Burst = {
  args: {
    read: async () =>
      events
        .slice(0, 12)
        .map(event => ({ ...event, type: 'job.succeeded', at: now })),
  },
  play: async ({ canvas }) => {
    await canvas.findByText(/Update invoice 30 /);
    await expect(canvas.getAllByRole('row').slice(1)).toHaveLength(8);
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
    await expect(canvas.getAllByRole('row').slice(1)).toHaveLength(8);
    connection.value = 'open';
    await canvas.findByText(/Update invoice 31 /);
    const rows = canvas.getAllByRole('row').slice(1);
    await expect(rows).toHaveLength(3);
    await expect(rows[0]).toHaveTextContent('Update invoice 33 ');
    await expect(rows[1]).toHaveTextContent('Update invoice 32 ');
  },
};

/** @type {StoryObj<typeof Activity>} */
export const EventDetails = {
  args: {
    read: async () => [
      {
        ...job(3),
        type: 'job.failed',
        data: { title: 'Build', error: 'Missing file' },
      },
      {
        ...job(2),
        type: 'job.failed',
        data: { title: 'Fix round 2: Deploy', error: 'Timeout' },
      },
      {
        ...job(1),
        type: 'approval.decided',
        subject: { kind: 'approval', id: 'K7QF' },
        data: { ref: 'K7QF', state: 'approved', by: 'passkey:Demo laptop' },
      },
    ],
  },
  play: async ({ canvas }) => {
    for (const [title, label, note] of [
      ['Build', 'Job failed', 'Missing file'],
      ['Deploy', 'Job failed', 'Timeout'],
      ['K7QF', 'Approval approved', 'Approved by Demo laptop'],
    ]) {
      const target = await canvas.findByText(title, { selector: '.truncate' });
      await userEvent.hover(target);
      const tip = canvas.getByRole('tooltip');
      await expect(tip).toHaveTextContent(label);
      await expect(tip).toHaveTextContent(note);
      await userEvent.unhover(target);
    }
  },
};
