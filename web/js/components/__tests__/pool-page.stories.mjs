import { signal } from '@preact/signals';
import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { storageKey } from '../../lib/pagination.mjs';
import { location, navigate } from '../../lib/router.mjs';
import { writePreference } from '../../lib/storage.mjs';
import { PoolPage } from '../../pages/runners/pool-page.mjs';
import { expectTableFits } from './table-fits.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { RunnerKind } from '../../pages/runners/types.d.ts' */

const HOUR = 3_600_000;
const REPO = 'acme-corp/website';

/** @type {RunnerKind} */
const KIND = {
  id: 'github',
  title: 'GitHub Actions',
  experimental: false,
  shape: 'orchestrated',
  enabled: true,
  minVersion: '2.329.0',
  mcp: false,
  unit: 'runner',
  work: 'workflow job',
  liveStates: ['busy'],
  endingActions: ['stop'],
  restartLabel: 'Clear faults',
  restartForOptions: false,
  ending: 'cancels {n} jobs',
  secret: null,
  removal: 'Its runners are removed.',
  shrinkResets: null,
};

const POOL = {
  id: 'rn_1',
  name: 'runner-local-01',
  kind: 'github',
  nodeId: 'n_1',
  desired: 'running',
  instances: 2,
  hasSecret: true,
  secretVersion: 1,
  mcpEnabled: false,
  observedAt: Date.now() - 7000,
  acceptance: { person: 'Owner', at: Date.now() - 48 * HOUR },
  options: { scope: `repo:${REPO}`, group: 'Default', labels: ['aws'] },
  warnings: ['persistent runners keep their files between jobs'],
  status: { state: 'running', busy: 1 },
  slots: [
    {
      n: 1,
      desired: 'running',
      status: {
        state: 'idle',
        runnerName: 'vsp-build-1-1',
        memoryBytes: 401_000_000,
      },
    },
    {
      n: 2,
      desired: 'running',
      status: {
        state: 'busy',
        runnerName: 'vsp-build-1-2',
        memoryBytes: 3_400_000_000,
        job: {
          repo: REPO,
          workflow: 'CI',
          url: `https://github.com/${REPO}/actions/runs/1`,
          startedAt: Date.now() - 160_000,
        },
      },
    },
  ],
};

const JOBS = [
  ['CodeQL', 1, 1, 'completed', null],
  ['CI', 2, 9, 'completed', null],
  ['CI', 1, 4, 'cancelled', 'timeout'],
  ['Release the website', 2, 2, 'ended', null],
].map(([workflow, slot, minutes, result, cancelledBy], index) => ({
  repo: REPO,
  workflow,
  url: `https://github.com/${REPO}/actions/runs/${index}`,
  slot,
  startedAt: Date.now() - (index + 1) * HOUR,
  endedAt: Date.now() - (index + 1) * HOUR + Number(minutes) * 60_000,
  result,
  cancelledBy,
}));

/** A full history: the longest job is one of the oldest. */
const MANY = Array.from({ length: 50 }, (_, index) => ({
  repo: REPO,
  workflow: index === 46 ? 'Nightly build' : `CI ${index + 1}`,
  url: `https://github.com/${REPO}/actions/runs/${index}`,
  slot: (index % 2) + 1,
  startedAt: Date.now() - (index + 1) * HOUR,
  endedAt: Date.now() - (index + 1) * HOUR + (index === 46 ? 50 : 3) * 60_000,
  result: 'completed',
}));

/** Who runs machines and queues everywhere, and is no owner. */
const OPERATOR = { admin: false, actions: ['operate'], projects: null };

/** How often the pool reported since the story began. */
const reports = signal(0);

/**
 * The page of a pool that reports again while it is open.
 *
 * @param {any} props - The args of the story
 * @returns {any} The page
 */
const Reporting = ({ pool, kind }) =>
  html`<div class="stack">
    <${PoolPage}
      pool=${{ ...pool, observedAt: pool.observedAt + reports.value }}
      node="build-1"
      kind=${kind}
      kinds=${[kind]}
      reload=${async () => {}}
      onTest=${async () => {}}
      onRemoved=${() => {}}
      shared=${html`<p class="muted">Settings every pool shares.</p>`}
    />
  </div>`;

/** @type {Meta<any>} - `tab` is the query of the address, `jobs` the history */
export default {
  title: 'Pages/RunnerPool',
  component: PoolPage,
  args: { tab: '', pool: POOL, kind: KIND, jobs: JOBS },
  beforeEach: ({ args }) => {
    const { hash } = window.location;
    navigate(`/integrations/runners/rn_1${args.tab ? `?${args.tab}` : ''}`, {
      replace: true,
    });
    const get = spyOn(api, 'get').mockImplementation(async path =>
      String(path).startsWith('/runners/')
        ? { jobs: args.jobs }
        : { nodes: [], accounts: [] }
    );

    return () => {
      get.mockRestore();
      navigate(hash.slice(1) || '/', { replace: true });
    };
  },
  render: args => html`<${Reporting} ...${args} />`,
};

/**
 * The state, facts and slots, without the history. What was typed in Settings
 * stays while another tab shows.
 *
 * @type {StoryObj<any>}
 */
export const Overview = {
  play: async ({ canvas, canvasElement }) => {
    await expect(
      canvas.getByRole('table', { name: /Runners of/ })
    ).toBeVisible();
    await expect(
      canvas.queryByRole('table', { name: 'Recent jobs' })
    ).toBeNull();
    await expect(canvas.queryByRole('button', { name: 'Save' })).toBeNull();

    await userEvent.click(canvas.getByRole('tab', { name: 'Settings' }));
    await expect(location.value.query.get('tab')).toBe('settings');
    const scope = canvas.getByRole('textbox', { name: /^Scope/ });
    await userEvent.clear(scope);
    await userEvent.type(scope, 'org:acme-corp');
    await userEvent.click(canvas.getByRole('tab', { name: 'Logs' }));
    await userEvent.click(canvas.getByRole('tab', { name: 'Settings' }));
    await expect(scope).toHaveValue('org:acme-corp');
    await userEvent.click(canvas.getByRole('tab', { name: 'Overview' }));
    await expect(location.value.query.get('tab')).toBeNull();
    await expectTableFits(canvasElement);
  },
};

/**
 * The history filters and sorts, and both are in the address.
 *
 * @type {StoryObj<any>}
 */
export const Logs = {
  args: { tab: 'tab=logs' },
  play: async ({ canvas, canvasElement }) => {
    const table = await canvas.findByRole('table', { name: 'Recent jobs' });
    await expectTableFits(canvasElement);
    /** @returns {string} The job of the first row */
    const first = () =>
      within(table).getAllByRole('rowheader')[0]?.textContent?.trim() ?? '';
    await expect(first()).toBe(`${REPO} · CodeQL`);

    // Cards have no headers to sort by, and a select in their place, behind
    // Filters on a phone.
    const more = canvas.queryByRole('button', { name: /^Filters/ });
    if (more?.checkVisibility()) {
      await userEvent.click(more);
    }
    const sort = canvas.queryByRole('combobox', { name: 'Sort' });
    if (sort?.checkVisibility()) {
      await userEvent.selectOptions(sort, '-for');
    } else {
      await userEvent.click(within(table).getByRole('button', { name: 'For' }));
    }
    await waitFor(() => expect(first()).toBe(`${REPO} · CI`));
    await expect(location.value.query.get('sort')).toBe('-for');

    navigate('/integrations/runners/rn_1?tab=logs&q=release', {
      replace: true,
    });
    await waitFor(() =>
      expect(within(table).getAllByRole('rowheader')).toHaveLength(1)
    );
    await expect(canvas.getByText('1 of 4 jobs')).toBeInTheDocument();
  },
};

/**
 * A page holds ten jobs, while the sort and the search cover all of them. A
 * search from a later page keeps the focus where it is typed.
 *
 * @type {StoryObj<any>}
 */
export const LogsPaged = {
  args: { tab: 'tab=logs&sort=-for', jobs: MANY },
  play: async ({ canvas, canvasElement }) => {
    const table = await canvas.findByRole('table', { name: 'Recent jobs' });
    const rows = () => within(table).getAllByRole('rowheader');
    await expect(rows()).toHaveLength(10);
    await expect(rows()[0]).toHaveTextContent('Nightly build');
    await expect(canvas.getByText('1–10 of 50')).toBeInTheDocument();
    await expectTableFits(canvasElement);

    await userEvent.click(canvas.getByRole('button', { name: 'Next' }));
    await canvas.findByText('11–20 of 50');
    await expect(location.value.query.get('page')).toBe('2');
    await expect(location.value.query.get('tab')).toBe('logs');

    const search = canvas.getByRole('searchbox');
    await userEvent.type(search, 'CI 1');
    // The search applies once the typing pauses, and starts again at page 1.
    await canvas.findByText('1–10 of 11');
    await expect(location.value.query.get('page')).toBeNull();
    await expect(search).toHaveFocus();
    await expect(search).toHaveValue('CI 1');
  },
};

/**
 * A larger size saved earlier shows everything, and keeps the selector that
 * goes back to fewer rows.
 *
 * @type {StoryObj<any>}
 */
export const LogsOfASavedSize = {
  args: { tab: 'tab=logs', jobs: MANY },
  beforeEach: () => {
    const key = storageKey('');
    writePreference(key, '50');

    return () => writePreference(key, null);
  },
  play: async ({ canvas }) => {
    const table = await canvas.findByRole('table', { name: 'Recent jobs' });
    await expect(within(table).getAllByRole('rowheader')).toHaveLength(50);
    await expect(
      canvas.getByRole('combobox', { name: 'Rows per page' })
    ).toHaveValue('50');
  },
};

/**
 * Who operates and is no owner reads the history and has no Settings, also
 * from a link to them.
 *
 * @type {StoryObj<any>}
 */
export const ForOperator = {
  args: { tab: 'tab=settings' },
  parameters: { rights: OPERATOR },
  play: async ({ canvas }) => {
    await expect(
      canvas.getAllByRole('tab').map(tab => tab.textContent?.trim())
    ).toEqual(['Overview', 'Logs']);
    await expect(canvas.getByRole('tab', { name: 'Overview' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    await expect(canvas.queryByRole('button', { name: 'Save' })).toBeNull();
    await expect(
      canvas.getByRole('button', { name: 'Drain runner-local-01' })
    ).toHaveClass('icon');
    await expect(canvas.getAllByRole('button', { name: 'Drain' })).toHaveLength(
      2
    );

    const name = 'More actions for runner-local-01';
    await userEvent.click(canvas.getByRole('button', { name }));
    const menu = within(canvas.getByRole('group', { name }));
    await expect(menu.getByRole('button', { name: 'Stop' })).toBeVisible();
    for (const owners of ['Configure', 'Remove']) {
      await expect(menu.queryByRole('button', { name: owners })).toBeNull();
    }
    await userEvent.keyboard('{Escape}');

    await userEvent.click(canvas.getByRole('tab', { name: 'Logs' }));
    await canvas.findByRole('table', { name: 'Recent jobs' });
  },
};

/**
 * A new report of the pool reads the history again, and keeps the table and
 * what is being typed while it does.
 *
 * @type {StoryObj<any>}
 */
export const LogsWhileThePoolReports = {
  args: { tab: 'tab=logs' },
  play: async ({ canvas }) => {
    await canvas.findByRole('table', { name: 'Recent jobs' });
    const search = canvas.getByRole('searchbox');
    await userEvent.type(search, 'code');
    const get = /** @type {any} */ (api.get);
    const reads = get.mock.calls.length;
    reports.value += 1;
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(reads));
    await expect(search).toBeInTheDocument();
    await expect(search).toHaveFocus();
    await expect(search).toHaveValue('code');
  },
};

/**
 * Filters that match nothing say so and can be cleared.
 *
 * @type {StoryObj<any>}
 */
export const LogsNoMatch = {
  args: { tab: 'tab=logs&q=nothing&result=ended' },
  play: async ({ canvas }) => {
    const none = await canvas.findByText('No matching jobs');
    await expect(none).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Reset filters' })
    );
    await canvas.findByRole('table', { name: 'Recent jobs' });
    await expect(location.value.query.get('result')).toBeNull();
    await expect(location.value.query.get('tab')).toBe('logs');
  },
};

/** @type {StoryObj<any>} */
export const LogsEmpty = {
  args: { tab: 'tab=logs', jobs: [] },
  play: async ({ canvas }) => {
    const none = await canvas.findByText('No jobs yet');
    await expect(none).toBeVisible();
    await expect(canvas.queryByRole('searchbox')).toBeNull();
  },
};

/**
 * A kind without a history names the command that reads its log.
 *
 * @type {StoryObj<any>}
 */
export const LogsOfClaude = {
  args: {
    tab: 'tab=logs',
    pool: { ...POOL, name: 'claude-main', kind: 'claude', options: {} },
    kind: { ...KIND, id: 'claude', unit: 'slot' },
  },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByText('vespiary runners logs claude-main')
    ).toBeVisible();
  },
};

/** @type {StoryObj<any>} */
export const Settings = {
  args: { tab: 'tab=settings' },
  play: async ({ canvas }) => {
    await expect(canvas.getByRole('button', { name: 'Save' })).toBeVisible();
    await expect(canvas.queryByRole('table')).toBeNull();
  },
};
