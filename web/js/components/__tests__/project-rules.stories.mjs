import { expect, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { MergeContext } from '../../lib/queue-resource.mjs';
import { ProjectRulesPage } from '../../pages/projects/rules.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const SETTINGS = /** @type {Record<string, unknown>} */ ({
  landing: { minApprovals: 1, countOwnApprovals: false },
  mergeQueue: {
    enabled: false,
    approvalMode: 'per-entry',
    queueReviewedWork: false,
    baseBranches: [],
  },
  swarm: {
    review: {
      enabled: true,
      paused: false,
      maxRounds: 7,
      autoExtend: true,
      autoExtendRounds: 3,
      maxTotalRounds: 12,
      autoCleanUp: true,
    },
  },
  messaging: { channels: [] },
  gitPolicy: { delivery: 'pull-request' },
});

const PROJECT = {
  id: 'p_1',
  name: 'acme-web',
  sourceKind: 'git',
  pushBranches: true,
  ci: {},
  orchestratorApproval: { own: true, allowed: true },
  providerOverrides: {
    mergeQueue: { enabled: true, baseBranches: ['main'] },
  },
};

const LANES = [
  {
    key: 'p_1:main',
    project: 'p_1',
    base: 'main',
    entries: [
      {
        id: 'j_1',
        title:
          'Keep the checkout total right when a voucher is removed twice in one visit',
        state: 'needs decision',
        short: 'Needs 2 approvals, only 1 person can give one',
      },
    ],
  },
];

/** @type {Meta<typeof ProjectRulesPage>} */
export default {
  title: 'Pages/ProjectRules',
  component: ProjectRulesPage,
  args: { id: 'p_1' },
  beforeEach: () => {
    const real = globalThis.fetch;
    globalThis.fetch = async input => {
      const path = new URL(String(input), location.href).pathname;
      const section = path.split('/settings/')[1];

      return Response.json(section ? { value: SETTINGS[section] } : PROJECT);
    };

    return () => {
      globalThis.fetch = real;
    };
  },
  render: args =>
    html`<${MergeContext.Provider}
      value=${{ data: LANES, loading: false, error: null, reload: async () => {}, replace: () => {} }}
    >
      <${ProjectRulesPage} ...${args} />
    <//>`,
};

/** @type {StoryObj<typeof ProjectRulesPage>} */
export const Rules = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() =>
      expect(
        canvas.getByRole('heading', { name: 'Rules of acme-web' })
      ).toBeVisible()
    );
    for (const name of [
      'Landing',
      'Always left to a person',
      'Reviews',
      'Checks after landing',
      'Pushes',
      'Who hears about it',
      'Waiting now',
    ]) {
      await expect(canvas.getByRole('heading', { name })).toBeVisible();
    }
    await expect(
      canvas.getByText(/orchestrator may approve a landing/)
    ).toBeVisible();
    await expect(canvas.getByText(/Keep the checkout total/)).toBeVisible();
    await expect(canvas.queryByRole('button')).toBeNull();
    await expect(canvasElement.scrollWidth).toBeLessThanOrEqual(
      canvasElement.clientWidth + 1
    );
  },
};
