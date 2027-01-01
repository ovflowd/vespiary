import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { location } from '../../lib/router.mjs';
import { AuditPanel } from '../../pages/system/audit-panel.mjs';
import { expectLiveAlignment } from './live-alignment.mjs';
import { openFilters } from './open-filters.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

const filters =
  'search=test&action=Cancelled+a+job&since=2026-01-01&until=2026-12-31';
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
 * @returns {boolean} Whether the check passes for audit cursor.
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
    const live = canvas.getByRole('button', {
      name: 'Live – pause live updates',
    });
    await expectLiveAlignment(root, live);
    await expect(live.getBoundingClientRect().height).toBeLessThan(28);
    await expect(url).toBe(`/audit/stream?${filters}&after=au_2`);
    await openFilters(root);
    const bar = canvas.getByRole('group', { name: 'Audit log filters' });
    // The search shows at all times, so only the other three count.
    await expect(bar.querySelector('.filters-toggle')).toHaveTextContent(
      /^Filters 3$/
    );
    // Each applies as it changes, so no button does.
    await expect(bar.querySelector('.primary')).toBeNull();
    const clear = canvas.getByRole('button', { name: 'Reset filters' });
    const controls = [...bar.querySelectorAll('input,select'), clear];
    await expect(controls).toHaveLength(5);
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
    const search = getComputedStyle(canvas.getByLabelText('Search'));
    for (const control of [...bar.querySelectorAll('input'), clear]) {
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

/** Every column says something the others do not, in words.
 * @type {StoryObj<typeof AuditPanel>} */
export const Words = {
  beforeEach: () => {
    const get = /** @type {ReturnType<typeof spyOn>} */ (
      /** @type {unknown} */ (api.get)
    );
    get.mockImplementation(async (/** @type {string} */ path) => ({
      entries: path.startsWith('/audit')
        ? [
            {
              ...entry,
              id: 'au_9',
              action: 'decision.answer',
              target: 'P4MX',
              data: {
                option: 'Land tested commit',
                note: 'Checked',
                selfApproved: true,
                onlyApprover: true,
              },
            },
            {
              ...entry,
              id: 'au_8',
              action: 'approval.approve',
              target: 'R2DN',
              data: {
                kind: 'updates.system',
                selfDecision: true,
                selfApproved: true,
              },
            },
            {
              ...entry,
              id: 'au_7',
              action: 'source.remote.create',
              target: 'fr_01m9cxvt68hxnstd9wpa2s',
              data: { kind: 'sftp', name: 'web-prod' },
            },
            {
              ...entry,
              id: 'au_6',
              action: 'integration.terms',
              target: 'scp',
              data: { kind: 'scp', person: 'cli' },
            },
            {
              ...entry,
              id: 'au_4',
              action: 'token.create',
              target: 't_01m9cxvt68hxnstd9wpa2s',
              data: { label: 'ops-deploy', role: 'admin' },
            },
            {
              ...entry,
              id: 'au_3',
              action: 'job.enqueue',
              target: 'j_01m9cxvt68hxnstd9wpa2s',
              data: { title: 'Tidy the build' },
            },
            {
              ...entry,
              id: 'au_5',
              action: 'approval.request',
              target: 'K7QF',
              data: { kind: 'orchestrator.decision', urgent: false },
            },
          ]
        : [],
      next: null,
    }));
  },
  play: async ({ canvasElement: root }) => {
    const canvas = within(root);
    const cells = async (/** @type {string} */ title) => {
      const action = await canvas.findByRole('cell', { name: title });
      const row = action.closest('tr');
      return [
        row?.querySelector('[data-label="Target"]')?.textContent?.trim(),
        ...Array.from(row?.querySelectorAll('.badge') ?? [], badge =>
          badge.textContent?.trim()
        ),
      ];
    };
    const added = await cells('Added a file remote');
    await expect(added).toEqual(['web-prod', 'Kind: sftp']);
    // A record that is gone has no name to load: the row keeps the recorded one.
    const token = await cells('Created a token');
    await expect(token).toEqual(['Token', 'Label: ops-deploy', 'Role: admin']);
    const queued = await cells('Queued a job');
    await expect(queued).toEqual(['Job', 'Title: Tidy the build']);
    const terms = await cells('Accepted terms');
    await expect(terms).toEqual(['SCP server']);
    const asked = await cells('Requested approval');
    await expect(asked).toEqual(['K7QF', 'Decision']);
    const landed = await cells('Answered a decision');
    await expect(landed).toEqual([
      'P4MX',
      'Self-approved',
      'Option: Land tested commit',
    ]);
    const marks = canvas.getAllByText('Self-approved', { selector: '.badge' });
    await expect(marks).toHaveLength(2);
    for (const mark of marks) {
      await expect(mark).toBeVisible();
      await expect(mark.scrollWidth).toBeLessThanOrEqual(mark.clientWidth);
    }
    // A mark does not push the time of its row away from the others'.
    const ends = Array.from(
      root.querySelectorAll('tbody [data-label="When"]'),
      time => Math.round(time.getBoundingClientRect().right)
    );
    await expect(new Set(ends).size).toBe(1);
    const own = await cells('Approved a request');
    await expect(own).toEqual([
      'R2DN',
      'Self-approved',
      'Upgrade system packages',
    ]);
    await expect(root).not.toHaveTextContent('orchestrator.decision');
    await openFilters(root);
    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'Action' }),
      'Added a person'
    );
    await expect(location.value.query.get('action')).toBe('Added a person');
  },
};

/** A link can filter by words the table does not have.
 * @type {StoryObj<typeof AuditPanel>} */
export const OtherWords = {
  beforeEach: () => {
    location.value = {
      ...location.value,
      query: new URLSearchParams('action=Passkey+add'),
    };
  },
  play: async ({ canvasElement: root }) => {
    const canvas = within(root);
    await openFilters(root);
    const action = canvas.getByRole('combobox', { name: 'Action' });
    await expect(action).toHaveValue('Passkey add');
    await userEvent.selectOptions(action, 'Added a person');
    await expect(action).toHaveValue('Added a person');
    await expect(
      within(action).queryByRole('option', { name: 'Passkey add' })
    ).toBeNull();
  },
};

/** Entries about a board name it, or say that it is one.
 * @type {StoryObj<typeof AuditPanel>} */
export const Boards = {
  beforeEach: () => {
    location.value = { ...location.value, query: new URLSearchParams() };
    const get = /** @type {ReturnType<typeof spyOn>} */ (
      /** @type {unknown} */ (api.get)
    );
    get.mockImplementation(async () => ({
      entries: [
        {
          ...entry,
          id: 'au_2',
          action: 'task.card-add',
          target: 'bd_01m9cxvt68hxnstd9wpa2s',
          data: { name: 'Release 2.0', task: 'Upload large files in parts' },
        },
        {
          ...entry,
          id: 'au_1',
          action: 'task.board-remove',
          target: 'bd_01m9cxvt68hxnstd9wpa2t',
          data: { shared: false },
        },
      ],
      next: null,
    }));
  },
  play: async ({ canvas }) => {
    for (const [action, target] of [
      ['Added a task to a board', 'Release 2.0'],
      ['Deleted a task board', 'Board'],
    ]) {
      const cell = await canvas.findByRole('cell', { name: action });
      const row = cell.closest('tr');
      await expect(
        row?.querySelector('[data-label="Target"]')
      ).toHaveTextContent(target);
    }
    await expect(
      canvas.getByText('Task: Upload large files in parts')
    ).toBeInTheDocument();
  },
};
