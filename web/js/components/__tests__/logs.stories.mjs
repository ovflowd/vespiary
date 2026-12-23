import { expect, within, waitFor } from 'storybook/test';

import { LogsPage } from '../../pages/logs.mjs';
import { expectLiveAlignment, openStream } from './live-alignment.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

const MINUTE = 60_000;
const first = 'j_0000000000000000000001';
const second = 'j_0000000000000000000002';
const account = 'ga_0000000000000000000003';
/** @type {import('../../pages/logs/rows.mjs').LogEntry[]} */
const entries = [
  {
    id: 'e6',
    source: 'event',
    type: 'orchestrator.nudged',
    category: 'orchestrator',
    level: 'info',
    subject: { kind: 'orchestrator', id: 'n_0000000000000000000001' },
    nodeId: 'n_0000000000000000000001',
    at: Date.now(),
    data: { jobIds: [first, second], reason: 'work' },
  },
  {
    id: 'a5',
    source: 'audit',
    type: 'git.grant',
    category: 'admin',
    level: 'notice',
    subject: { kind: 'target', id: account },
    nodeId: null,
    at: Date.now() - MINUTE,
    actor: { name: `job:${first}`, via: 'executor' },
    data: { purpose: 'push', projectId: 'p_0000000000000000000001' },
  },
  {
    id: 'e4',
    source: 'event',
    type: 'job.leased',
    category: 'jobs',
    level: 'info',
    subject: { kind: 'job', id: first },
    nodeId: 'n_0000000000000000000001',
    at: Date.now() - 2 * MINUTE,
    data: { nodeId: 'n_0000000000000000000001', attempt: 1, maxAttempts: 3 },
  },
  {
    id: 'a3',
    source: 'audit',
    type: 'job.enqueue',
    category: 'admin',
    level: 'notice',
    subject: { kind: 'target', id: first },
    nodeId: null,
    at: Date.now() - 3 * MINUTE,
    actor: { name: 'token:release', via: 'token' },
    data: {},
  },
  {
    id: 'e2',
    source: 'event',
    type: 'plugin.check',
    category: 'system',
    level: 'info',
    subject: null,
    nodeId: 'n_0000000000000000000001',
    at: Date.now() - 4 * MINUTE,
    data: { result: 'passed', checks: 4 },
  },
  {
    id: 'e1',
    source: 'event',
    type: 'job.requeued',
    category: 'jobs',
    level: 'info',
    subject: { kind: 'job', id: first },
    nodeId: 'n_0000000000000000000001',
    at: Date.now() - 5 * MINUTE,
    data: { by: `token:job ${second}`, reason: 'resume' },
  },
  {
    id: 'a0',
    source: 'audit',
    type: 'review.transition',
    category: 'admin',
    level: 'notice',
    subject: { kind: 'target', id: second },
    nodeId: null,
    at: Date.now() - 6 * MINUTE,
    actor: { name: 'review-autopilot', via: 'daemon' },
    data: {},
  },
  {
    id: 'e0',
    source: 'event',
    type: 'board.updated',
    category: 'orchestrator',
    level: 'info',
    subject: null,
    nodeId: 'n_0000000000000000000001',
    at: Date.now() - 7 * MINUTE,
    data: { by: 'token=[redacted]', length: 20 },
  },
];

const responses = new Map([
  ['logs', { entries, next: null }],
  [
    'projects',
    { projects: [{ id: 'p_0000000000000000000001', name: 'Dashboard' }] },
  ],
  ['nodes', { nodes: [{ id: 'n_0000000000000000000001', name: 'office' }] }],
  [
    'jobs',
    {
      jobs: [
        { id: first, title: 'Repair login' },
        { id: second, title: 'Update docs' },
      ],
    },
  ],
  ['git/accounts', { accounts: [{ id: account, label: 'Release bot' }] }],
]);

/** @type {Meta<typeof LogsPage>} */
export default {
  title: 'Pages/Logs',
  component: LogsPage,
  beforeEach: () => {
    const restore = openStream();
    const real = globalThis.fetch;
    globalThis.fetch = async input => {
      const url = new URL(String(input), location.href);
      const result = responses.get(url.pathname.replace('/api/v1/', ''));
      return result ? Response.json(result) : real(input);
    };
    return () => {
      restore();
      globalThis.fetch = real;
    };
  },
};

/** @type {StoryObj<typeof LogsPage>} */
export const Mixed = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expectLiveAlignment(
      canvasElement,
      canvas.getByRole('heading', { name: 'Logs' })
    );
    // The severity it starts with leaves out only debug entries: no filter.
    await expect(
      canvasElement.querySelector('.filters-toggle')
    ).toHaveTextContent(/^Filters$/);
    const [docs] = await canvas.findAllByRole('link', {
      name: 'Update docs',
    });
    await expect(docs).toHaveAttribute('href', `#/jobs/${second}`);
    await expect(docs.parentElement).toHaveTextContent(
      'Repair login, Update docs'
    );
    await waitFor(() =>
      expect(canvasElement).toHaveTextContent(
        'Repair login received Git credentials from Release bot for a push (Dashboard)'
      )
    );
    await expect(canvasElement).toHaveTextContent(
      'Repair login leased on office (attempt 1/3)'
    );
    await expect(canvasElement).toHaveTextContent(
      'Token “release” queued Repair login'
    );
    await expect(canvas.getByText('Plugin check')).not.toHaveAttribute('href');
    for (const text of [
      'Repair login · Resumed by Update docs',
      'review-autopilot updated the review loop for Update docs',
      'Board updated by a token',
    ]) {
      await expect(canvasElement).toHaveTextContent(text);
    }
    await expect(canvasElement.innerText).not.toMatch(
      /redacted|unavailable|Untitled/
    );
    const list = /** @type {HTMLElement} */ (docs.closest('.table-wrap'));
    await expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
    // The description links to the job already.
    await expect(canvas.queryByRole('link', { name: 'Job leased' })).toBeNull();
    await expect(canvasElement).not.toHaveTextContent(/job\.leased|n_0000/);
  },
};
