import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { location } from '../../lib/router.mjs';
import { AuditPanel } from '../../pages/security/audit-panel.mjs';
import { expectLiveAlignment } from './live-alignment.mjs';
import { openFilters } from './open-filters.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

const filters =
  'search=test&action=job.cancel&actor=cli&since=2026-01-01&until=2026-12-31';
const entry = {
  at: Date.UTC(2026, 1, 1),
  actor: 'cli',
  via: 'socket',
  action: 'job.cancel',
  data: {},
};
/** @type {EventSource} */
let stream;
let url = '';

/** Send a matching audit frame from the fake endpoint.
 * @param {string} id - Audit cursor
 */
const send = id =>
  stream.dispatchEvent(
    new MessageEvent('audit', {
      data: JSON.stringify({ ...entry, id, target: `test-${id}` }),
    })
  );

/** @type {Meta<typeof AuditPanel>} */
export default {
  title: 'Security/LiveAudit',
  component: AuditPanel,
  beforeEach: ({ parameters }) => {
    const route = location.value;
    location.value = { ...route, query: new URLSearchParams(filters) };
    const get = spyOn(api, 'get').mockImplementation(async path => {
      const older = path.includes('before=');
      const id = older ? 'au_1' : 'au_2';
      return {
        entries: [{ ...entry, id, target: `test-${id}` }],
        next: parameters.paged && !older ? id : null,
      };
    });
    const source = spyOn(api, 'stream').mockImplementation(path => {
      url = path;
      stream = /** @type {EventSource} */ (new EventTarget());
      stream.close = () => {};
      queueMicrotask(() => stream.dispatchEvent(new Event('open')));
      return stream;
    });
    return () => {
      location.value = route;
      get.mockRestore();
      source.mockRestore();
    };
  },
};

/** @type {StoryObj<typeof AuditPanel>} */
export const Live = {
  play: async ({ canvasElement: root }) => {
    const canvas = within(root);
    await canvas.findByText('Live');
    // One control says that it is live and pauses it, as small as a badge.
    const live = canvas.getByRole('button', { name: 'Pause live updates' });
    await expectLiveAlignment(root, live);
    await expect(live.getBoundingClientRect().height).toBeLessThan(28);
    await expect(url).toBe(`/audit/stream?${filters}&after=au_2`);
    await openFilters(root);
    const bar = canvas.getByRole('search');
    // The search shows at all times, so only the other four count.
    await expect(bar.querySelector('.filters-toggle')).toHaveTextContent(
      /^Filters 4$/
    );
    const controls = [
      ...bar.querySelectorAll('input,button:not(.filters-toggle)'),
    ];
    await expect(controls).toHaveLength(7);
    const height =
      Number.parseFloat(getComputedStyle(document.documentElement).fontSize) *
      2.4;
    for (const control of controls) {
      const rect = control.getBoundingClientRect();
      await expect(Math.abs(rect.height - height)).toBeLessThan(1);
      await expect(rect.right).toBeLessThanOrEqual(
        bar.getBoundingClientRect().right + 1
      );
    }
    const filter = canvas.getByText('Filter');
    await expect(filter).toHaveClass('primary');
    const search = getComputedStyle(canvas.getByLabelText('Search'));
    for (const control of [
      ...bar.querySelectorAll('input'),
      canvas.getByText('Clear'),
    ]) {
      const style = getComputedStyle(control);
      await expect(style.border).toBe(search.border);
      await expect(style.borderRadius).toBe(search.borderRadius);
      await expect(style.backgroundColor).toBe(search.backgroundColor);
    }
    await expect(bar.scrollWidth).toBeLessThanOrEqual(bar.clientWidth);
    window.scrollTo({ top: 0 });
    send('au_3');
    send('au_3');
    await waitFor(() =>
      expect(root.querySelector('tbody tr')).toHaveTextContent('test-au_3')
    );
    await expect(root.querySelectorAll('tbody tr')).toHaveLength(2);
    send('au_1');
    await waitFor(() =>
      expect(root.querySelector('tbody tr')).toHaveTextContent('test-au_1')
    );
    await userEvent.click(live);
    send('au_4');
    send('au_5');
    await canvas.findByText('2 new entries');
    await expect(root).not.toHaveTextContent('test-au_4');
    await userEvent.click(live);
    await waitFor(() =>
      expect(root.querySelector('tbody tr')).toHaveTextContent('test-au_5')
    );
  },
};

/** @type {StoryObj<typeof AuditPanel>} */
export const OlderPages = {
  parameters: { paged: true },
  play: async ({ canvasElement: root }) => {
    const canvas = within(root);
    await canvas.findByText('Live');
    canvas.queryByText('Load older')?.click();
    await canvas.findByText('test-au_1');
    send('au_3');
    const reload = await canvas.findByText('New entries: reload');
    await expect(root).not.toHaveTextContent('test-au_3');
    const previous = stream;
    await userEvent.click(reload);
    await waitFor(() => expect(stream).not.toBe(previous));
  },
};

/** @type {StoryObj<typeof AuditPanel>} */
export const Scrolled = {
  play: async ({ canvasElement: root }) => {
    const canvas = within(root);
    await canvas.findByText('Live');
    window.scrollTo({ top: 0 });
    for (let i = 30; i < 60; i++) {
      send(`au_${i}`);
    }
    await canvas.findByText('test-au_59');
    window.scrollTo({ top: 200 });
    await waitFor(() => expect(window.scrollY).toBeGreaterThan(120));
    send('au_60');
    const pill = await canvas.findByText('1 new entry');
    await expect(root).not.toHaveTextContent('test-au_60');
    await userEvent.click(pill);
    await canvas.findByText('test-au_60');
  },
};
