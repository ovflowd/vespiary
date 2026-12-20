import { expect, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import {
  ApprovalCard,
  ApprovalKind,
  ApprovalState,
} from '../approval-card.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * An approval as the API returns it.
 *
 * @param {Record<string, any>} fields - What differs from a pending deploy
 * @returns {any} The approval
 */
const approval = fields => ({
  id: 'ap_demo',
  ref: 'R2DN',
  kind: 'deploy',
  summary:
    'Deploy **acme-web** `v4.18.0` to production: 12 merged changes, including the checkout total fix.',
  detail: { project: 'acme-web', version: 'v4.18.0' },
  requestedBy: 'token:orchestrator:east',
  sessionId: null,
  jobId: null,
  state: 'pending',
  decidedBy: null,
  decidedVia: null,
  createdAt: Date.now() - 8 * MINUTE,
  expiresAt: Date.now() + 4 * HOUR,
  decidedAt: null,
  ...fields,
});

const FILES = [
  'index.html',
  'plans.json',
  'compare.html',
  'faq.html',
  'enterprise.html',
  'styles/pricing.css',
  'scripts/toggle.js',
  'img/team.svg',
  'i18n/de.json',
  'i18n/fr.json',
  'sitemap.xml',
];

const WRITE = {
  id: 'sw_demo',
  changes: [
    ...FILES.map((path, index) => ({
      path: `pricing/${path}`,
      action: index < 2 ? 'modify' : 'add',
    })),
    { path: 'pricing/plans-2026.json', action: 'delete' },
  ],
  skipped: [],
};

/** @type {Meta<typeof ApprovalCard>} */
export default {
  title: 'Data/ApprovalCard',
  component: ApprovalCard,
  subcomponents: { ApprovalKind, ApprovalState },
  args: { onDecide: async () => {} },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const ReviewLoop = {
  args: {
    approval: approval({
      kind: 'approval',
      summary: 'Review limit reached for the project settings fix.',
      detail: {
        head: 'a'.repeat(40),
        history: '#7 Changes requested',
        report: 'Saving still loses the draft.',
        choices: ['land', 'another', 'three', 'cancel'],
        rootCauses: ['Draft loss'],
        minors: ['Rename the local variable.'],
      },
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('#7 Changes requested')).toBeVisible();
    for (const name of [
      'Another round',
      'Three more rounds',
      'Cancel loop',
      'Land as is with follow-ups',
    ]) {
      await expect(canvas.getByRole('button', { name })).toBeVisible();
    }
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const ReviewLoopWithoutCurrentReview = {
  args: {
    approval: approval({
      kind: 'approval',
      summary: 'The fix report is incomplete.',
      detail: {
        history: '#7 Changes requested',
        choices: ['another', 'cancel'],
      },
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('button', { name: 'Another round' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Cancel loop' })
    ).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: /Land as is/ })
    ).toBeNull();
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const DisabledLand = {
  args: { approval: approval({ kind: 'land', summary: 'Land previous job' }) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Land is disabled')).toBeVisible();
    await expect(canvas.getByRole('button', { name: /Deny/ })).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: /Approve|Withdraw/ })
    ).toBeNull();
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const InTheRequestersWords = { args: { approval: approval({}) } };

/** @type {StoryObj<typeof ApprovalCard>} */
export const WriteBack = {
  args: {
    approval: approval({
      ref: 'P4MX',
      kind: 'source.write',
      requestedBy: 'vespiary',
      jobId: 'j_01demo',
      summary:
        'Write back to `web-prod:marketing` for project marketing-site (job j_01demo, `Update pricing for the 2027 plans`)\n11 to add or change, 1 to delete',
      detail: { project: 'marketing-site', remote: 'web-prod', files: 12 },
      expiresAt: Date.now() + 23 * HOUR,
    }),
    facts: {
      projectName: 'marketing-site',
      nodeName: 'node-1',
      job: { title: 'Update pricing for the 2027 plans', state: 'succeeded' },
      write: WRITE,
    },
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const DestructiveAndUrgent = {
  args: {
    approval: approval({
      ref: 'Q8VB',
      kind: 'queue.clear',
      requestedBy: 'token:alex-laptop',
      summary:
        'Clear the queue: cancel 7 queued job(s) of project ml-experiments',
      detail: { project: 'ml-experiments', state: 'queued', count: 7 },
      expiresAt: Date.now() + 9 * MINUTE,
    }),
    facts: { projectName: 'ml-experiments' },
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const Decided = {
  args: {
    approval: approval({
      state: 'denied',
      decidedBy: 'Claudio',
      deciderPersonId: 'person_story',
      decidedVia: 'discord:ch_demo',
      decidedAt: Date.now() - 20 * MINUTE,
    }),
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByRole('link', { name: 'Claudio' })).toHaveAttribute(
      'href',
      '#/people?person=person_story'
    );
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const WithdrawnOnTheCli = {
  args: {
    approval: approval({
      ref: 'W5NP',
      kind: 'node.files.fetch',
      requestedBy: 'token:job j_01demo',
      jobId: 'j_01demo',
      summary:
        'Fetch logs:app/2026-12-16.log (4.2 MB, sha256 9f2c41aa07d3…) from node node-3 to the primary',
      detail: { root: 'logs', path: 'app/2026-12-16.log', node: 'n_demo3' },
      state: 'cancelled',
      decidedBy: 'cli',
      decidedVia: 'socket',
      decidedAt: Date.now() - 3 * HOUR,
    }),
    facts: { nodeName: 'node-3' },
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const InAGrid = {
  render: () =>
    html`<div class="grid wide">
      <${ApprovalCard}
        approval=${approval({ ref: 'K7QF', kind: 'migration', expiresAt: Date.now() + 40 * MINUTE })}
        onDecide=${async () => {}}
      />
      <${ApprovalCard} approval=${approval({})} onDecide=${async () => {}} />
    </div>`,
};

/**
 * As someone whose roles don't let them decide: the decisions say why, and
 * withdrawing, an owner's step, is not offered.
 *
 * @type {StoryObj<typeof ApprovalCard>}
 */
export const DecidingDenied = {
  args: {
    approval: approval({}),
    denied:
      'Your roles don’t let you decide approvals. An owner can make you an approver on the People page.',
    withdraw: false,
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const ToolCall = {
  args: {
    approval: approval({
      kind: 'mcp-server',
      summary: 'Allow files.write this time?',
      detail: {
        tool: 'write',
        description: 'Save text',
        arguments: { path: 'notes.md', text: 'Notes' },
      },
    }),
  },
};
