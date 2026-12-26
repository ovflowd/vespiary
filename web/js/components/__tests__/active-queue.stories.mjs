import { useState } from 'preact/hooks';
import { expect, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { LIVE_RELOAD_DEBOUNCE_MS } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import { useJobs } from '../../pages/queue/jobs.mjs';

/** @import { VNode } from 'preact' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * Shows the jobs returned by the Active Queue loader.
 *
 * @param {{ merge?: boolean }} props - Whether the Merge queue tab is open first
 * @returns {VNode} Markup for the queue.
 */
const Queue = ({ merge = false }) => {
  const [merging, setMerging] = useState(merge);
  const { jobs } = useJobs(
    { view: 'active', project: '', state: '', q: '' },
    merging
  );
  return html`${merge && html`<button onClick=${() => setMerging(!merging)}>Switch tab</button>`}
    <ul>
      ${jobs.data?.jobs.map((/** @type {{title:string}} */ job) => html`<li>${job.title}</li>`)}
    </ul>`;
};

/**
 * Simulates an update while the Active Queue is loading its second page.
 * @returns {{ restore(): void; updateWhileLoading(): Promise<number>; finishPage: (value: any) => void; loads: () => number }} Simulates an update while the Active Queue is loading its second page.
 */
const mockQueue = () => {
  const fetch = globalThis.fetch;
  const stream = api.stream;
  const events = new EventTarget();
  api.stream = () =>
    /** @type {EventSource} */ (
      /** @type {unknown} */ ({
        addEventListener: events.addEventListener.bind(events),
        /** Closes the simulated stream. */
        close() {},
      })
    );
  connectLive();
  const started = Promise.withResolvers();
  const secondPage = Promise.withResolvers();
  let loads = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input), window.location.href);
    if (!url.pathname.endsWith('/queue')) {
      return fetch(input, init);
    }
    if (!url.searchParams.has('after')) {
      loads += 1;
      return Response.json({
        jobs: [{ title: `First page ${loads}` }],
        next: 'page-2',
      });
    }
    started.resolve(undefined);
    await secondPage.promise;
    init?.signal?.throwIfAborted();
    return Response.json({ jobs: [{ title: 'Second page' }], next: null });
  };
  return {
    /** Stop the mocks once the story unmounts. */
    restore() {
      disconnectLive();
      globalThis.fetch = fetch;
      api.stream = stream;
    },
    /**
     * Simulate the event while the current load is still blocked.
     * @returns {Promise<number>} Simulate the event while the current load is still blocked.
     */
    async updateWhileLoading() {
      await started.promise;
      events.dispatchEvent(
        new MessageEvent('job.queued', { data: '{"type":"job.queued"}' })
      );
      await new Promise(resolve =>
        setTimeout(resolve, 2 * LIVE_RELOAD_DEBOUNCE_MS)
      );
      return loads;
    },
    finishPage: secondPage.resolve,
    /**
     * How often the queue was asked for.
     * @returns {number} How often the queue was asked for.
     */
    loads: () => loads,
  };
};

let queue = /** @type {ReturnType<typeof mockQueue>} */ (
  /** @type {unknown} */ (null)
);

/** @type {Meta<typeof Queue>} */
export default {
  title: 'Queue/ActiveQueue',
  component: Queue,
  beforeEach: () => {
    queue = mockQueue();
    return queue.restore;
  },
};

/** @type {StoryObj<typeof Queue>} */
export const SlowPage = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const loads = await queue.updateWhileLoading();
    queue.finishPage(undefined);
    await expect(loads).toBe(1);
    await expect(canvas.findByText('Second page')).resolves.toBeVisible();
    await expect(canvas.findByText('First page 2')).resolves.toBeVisible();
  },
};

/** The Merge queue tab shows no jobs, so it asks for none.
 * @type {StoryObj<typeof Queue>} */
export const MergeTab = {
  args: { merge: true },
  play: async ({ canvas }) => {
    const button = canvas.getByRole('button', { name: 'Switch tab' });
    await expect(queue.loads()).toBe(0);
    queue.finishPage(undefined);
    await userEvent.click(button);
    await canvas.findByText('First page 1');
    await userEvent.click(button);
    await waitFor(() => expect(canvas.queryByText('First page 1')).toBeNull());
    await expect(queue.loads()).toBe(1);
  },
};
