import { expect, fn, spyOn, userEvent, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { SelectablePool as PoolCard } from '../../pages/runners/pool-card.mjs';
import layout from './story-layout.module.css';
import { expectTableFits } from './table-fits.mjs';
import { expectVisibleIconButton } from './visible-icon-button.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { RunnerKind } from '../../pages/runners/types.d.ts' */

/** @type {RunnerKind} */
const KIND = {
  id: 'claude',
  title: 'Claude Code',
  experimental: false,
  shape: 'orchestrated',
  enabled: true,
  minVersion: '2.1.0',
  mcp: true,
  unit: 'slot',
  work: 'session',
  liveStates: ['busy'],
  endingActions: [],
  restartLabel: 'Restart orchestrator',
  restartForOptions: true,
  ending: 'Ends {n} sessions.',
  secret: null,
  removal: 'Its slots are reset.',
  shrinkResets: null,
};

const POOL = {
  id: 'rn_1',
  name: 'claude-main',
  kind: 'claude',
  nodeId: 'n_1',
  desired: 'running',
  instances: 2,
  hasSecret: true,
  secretVersion: 2,
  mcpEnabled: true,
  observedAt: Date.now() - 60_000,
  acceptance: { person: 'Owner', at: Date.now() - 86_400_000 },
  options: {},
  status: { state: 'running', busy: 1 },
  slots: [
    {
      n: 1,
      desired: 'running',
      status: { state: 'busy', runnerId: 'runner_01AbCd' },
    },
    { n: 2, desired: 'running', status: { state: 'idle' } },
  ],
};

const GIT_ACCOUNT = `ga_${'1'.repeat(22)}`;
const configure = fn();

/** @type {Meta<typeof PoolCard>} */
export default {
  title: 'Pages/PoolCard',
  component: PoolCard,
  render: () =>
    html`<div class="stack">
      ${[
        POOL,
        {
          ...POOL,
          id: 'rn_2',
          name: 'spare',
          desired: 'stopped',
          status: { state: 'stopped' },
          slots: [],
        },
      ].map(
        pool =>
          html`<${PoolCard}
            pool=${pool}
            node="build-1"
            kind=${KIND}
            reload=${async () => {}}
            configure=${configure}
          />`
      )}
    </div>`,
};

/**
 * What a pool does next is a button, everything else is in its menu, and no
 * button competes with the page's Add pool.
 *
 * @type {StoryObj<typeof PoolCard>}
 */
export const States = {
  play: async ({ canvas, canvasElement }) => {
    await expect(canvasElement.querySelector('.primary')).toBeNull();
    await expect(canvasElement).not.toHaveTextContent('n_1');
    const start = canvas.getByRole('button', { name: 'Start spare' });
    await expectVisibleIconButton(start);
    await expect(start).toHaveTextContent(/^$/);
    const name = 'More actions for spare';
    await userEvent.click(canvas.getByRole('button', { name }));
    const menu = within(canvas.getByRole('group', { name }));
    await expect(menu.getByRole('button', { name: 'Remove' })).toBeVisible();
    await userEvent.click(menu.getByRole('button', { name: 'Configure' }));
    await expect(configure).toHaveBeenCalled();
  },
};

const GITHUB = {
  ...POOL,
  id: 'rn_3',
  name: 'ci-large',
  kind: 'github',
  options: {
    scope: 'org:acme-corp',
    group: 'Default',
    labels: ['self-hosted', 'linux', 'x64'],
    account: GIT_ACCOUNT,
  },
  slots: [
    {
      n: 1,
      desired: 'running',
      status: {
        state: 'busy',
        runnerName: 'build-1-ci-large-1',
        memoryBytes: 1_932_735_283,
        job: {
          repo: 'acme-corp/website',
          workflow: 'Test on Node 24',
          url: 'https://github.com/acme-corp/website/actions/runs/1',
          startedAt: Date.now() - 400_000,
        },
      },
    },
    { n: 2, desired: 'stopped', status: { state: 'stopped' } },
  ],
};

/**
 * The runners and their work fit the card at every width, and the credential
 * is the account's name. The card leads to the pool's page, which has the job
 * history it leaves out.
 *
 * @type {StoryObj<typeof PoolCard>}
 */
export const Github = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      accounts: [{ id: GIT_ACCOUNT, label: 'acme-bot' }],
      jobs: [
        {
          ...GITHUB.slots[0].status.job,
          slot: 1,
          endedAt: Date.now() - 100_000,
          result: 'succeeded',
        },
      ],
    });
    return () => get.mockRestore();
  },
  render: () =>
    html`<${PoolCard}
      pool=${GITHUB}
      node="build-1"
      kind=${{ ...KIND, id: 'github', mcp: false, work: 'workflow job' }}
      reload=${async () => {}}
      page="/integrations/runners/rn_3"
      configure=${configure}
    />`,
  play: async ({ canvas, canvasElement }) => {
    await expect(
      canvas.getByRole('link', { name: 'ci-large' })
    ).toHaveAttribute('href', '#/integrations/runners/rn_3');
    const account = await canvas.findByText('Git account acme-bot');
    await expect(account).toBeVisible();
    // Nothing asks for the pool's detail, where its jobs are.
    await expect(api.get).not.toHaveBeenCalledWith(
      expect.stringMatching(/^\/runners\//),
      expect.anything()
    );
    await expect(
      canvas.queryByRole('table', { name: 'Recent jobs' })
    ).toBeNull();
    const tables = canvasElement.querySelectorAll('.table-wrap');
    await expect(tables).toHaveLength(1);
    for (const table of tables) {
      await expect(table.scrollWidth).toBeLessThanOrEqual(table.clientWidth);
    }
  },
};

/** @type {StoryObj<typeof PoolCard>} */
export const Codex = {
  render: () =>
    html`<${PoolCard}
      pool=${{ ...POOL, kind: 'codex', name: 'codex', local: true, slots: [{ n: 1, desired: 'running', status: { state: 'running', signedIn: true } }] }}
      node="build-1"
      kind=${{ ...KIND, id: 'codex', unit: 'instance' }}
      reload=${async () => {}}
      configure=${configure}
    />`,
  play: async ({ canvas, canvasElement }) => {
    await expect(
      canvas.getByRole('button', { name: 'Pair device' })
    ).toBeVisible();
    await expect(canvasElement.querySelector('.primary')).toBeNull();
    const table = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.table-wrap')
    );
    await expect(table.scrollWidth).toBeLessThanOrEqual(table.clientWidth);
  },
};

/**
 * Beside the sidebar of a small laptop only an id breaks, never a word.
 *
 * @type {StoryObj<typeof PoolCard>}
 */
export const SmallLaptop = {
  render: () =>
    html`<div class=${layout.overviewFrame}>
      <${PoolCard}
        pool=${{
          ...POOL,
          slots: POOL.slots.map(slot => ({
            ...slot,
            observedAt: Date.now() - 60_000,
            status: {
              state: 'busy',
              runnerId: 'runner_01AbCdEfGhIjKlMnOpQrStUvWxYz',
            },
          })),
        }}
        node="claude-node-3"
        kind=${KIND}
        reload=${async () => {}}
        configure=${configure}
      />
    </div>`,
  play: async ({ canvas, canvasElement }) => {
    await expect(canvas.getAllByText('Running')[0]).toBeVisible();
    await expectTableFits(canvasElement);
  },
};

/** The note names the node, not its id.
 * @type {StoryObj<typeof PoolCard>} */
export const CodexElsewhere = {
  render: () =>
    html`<${PoolCard}
      pool=${{ ...POOL, kind: 'codex', name: 'codex', local: false, slots: [] }}
      node="build-1"
      kind=${{ ...KIND, id: 'codex', unit: 'instance' }}
      reload=${async () => {}}
      configure=${configure}
    />`,
  play: async ({ canvas, canvasElement }) => {
    await expect(
      canvas.getByText(/run as the instance's user on build-1, so only/)
    ).toBeVisible();
    await expect(canvasElement).not.toHaveTextContent('n_1');
  },
};

/** @type {StoryObj<typeof PoolCard>} */
export const SelectSlots = {
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
    await userEvent.click(canvas.getByLabelText('Select page'));
    await expect(canvas.getByText('2 selected')).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
    await expect(
      canvas.getByRole('menuitem', { name: /Drain 2/ })
    ).toBeVisible();
    await expect(
      canvas.queryByRole('menuitem', { name: /End session/ })
    ).toBeNull();
    await userEvent.keyboard('{Escape}{Escape}');
    await expect(canvas.queryByLabelText('Select page')).toBeNull();
  },
};
