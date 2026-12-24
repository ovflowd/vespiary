import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api, ApiError } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { jobPath, location, navigate } from '../../lib/router.mjs';
import { status } from '../../lib/status.mjs';
import { JobPage } from '../../pages/job.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const HOUR = 3_600_000;
const NODE = 'n_01ma29xsncq7zacrbqwq90';
const HEAD = '4f1c2ab9d07e6538a1b2c3d4e5f60718293a4b5c';

/** A finished job as GET /jobs/:id returns it. */
const JOB = {
  id: 'j_01ma29xsncq7zacrbqwq90',
  title: 'Fix the flaky checkout total test',
  state: 'succeeded',
  kind: 'agent',
  projectId: 'p_01ma1x',
  provider: 'codex',
  model: 'gpt-5.5',
  accountId: 'acc_me',
  mode: 'rw',
  branch: 'vespiary/j_01ma29xsncq7zacrbqwq90',
  baseRef: 'main',
  metadata: {
    commits: 2,
    commit: HEAD,
    baseCommit: 'b'.repeat(40),
    pushed: true,
  },
  leaseNode: NODE,
  priority: 0,
  attempts: 1,
  maxAttempts: 3,
  prompt: 'Fix the flaky checkout total test.',
  createdAt: Date.now() - 2 * HOUR,
  startedAt: Date.now() - 2 * HOUR,
  finishedAt: Date.now() - HOUR,
  createdBy: 'main',
};

const PROJECT = {
  id: JOB.projectId,
  name: 'acme-web',
  sourceKind: 'git',
  source: 'git@github.com:acme/web.git',
  commitRoot: 'https://github.com/acme/web/commit/',
};

const NODES = [
  { id: NODE, name: 'hive-east' },
  { id: 'n_job1', name: 'job-1' },
];

const FILES = [
  {
    path: 'src/checkout/total.ts',
    status: 'modify',
    additions: 3,
    deletions: 2,
  },
  { path: 'src/checkout/cents.ts', status: 'add', additions: 24, deletions: 0 },
  {
    path: 'src/checkout/round.ts',
    status: 'delete',
    additions: 0,
    deletions: 18,
  },
  {
    path: 'test/checkout/total & tax.test.ts',
    status: 'rename',
    oldPath: 'test/checkout.test.ts',
    additions: 9,
    deletions: 1,
  },
];

const PATCH = `@@ -1,9 +1,10 @@
 import type { Line } from './types';
+import { toCents } from './cents';

 /** What the customer pays, in euros. */
 export const total = (lines: Line[]) => {
-  const rounded = lines.map(line => Math.round(line.price * line.count * 100) / 100);
-  return rounded.reduce((sum, value) => sum + value, 0);
+  const cents = lines.reduce((sum, line) => sum + toCents(line.price) * line.count, 0);
+  return cents / 100;
 };
`;

/** What GET /jobs/:id/changes returns for it. */
const CHANGES = {
  base: 'b'.repeat(40),
  head: HEAD,
  note: null,
  commits: [
    {
      sha: HEAD,
      subject: 'fix(checkout): sum in cents and round once',
      author: 'Robin Lee',
      at: Date.now() - HOUR,
    },
    {
      sha: '90ab12cd34ef567890ab12cd34ef567890ab12cd',
      subject: 'test(checkout): cover three items at 0.10',
      author: 'Robin Lee',
      at: Date.now() - 1.5 * HOUR,
    },
  ],
  commitsTruncated: false,
  files: FILES,
  filesTruncated: false,
};

/**
 * Opens the job's Changes, as its address does, with a fake API behind it.
 *
 * @param {{ job?: any, changes?: () => Promise<any>, section?: string }}
 * [answers] - What differs from the job and changes above, and the section
 * @returns {() => () => void} The story's `beforeEach`
 */
const opened =
  ({ job = JOB, changes = async () => CHANGES, section = 'changes' } = {}) =>
  () => {
    const path = jobPath(JOB.id);
    const original = window.location.href;
    const route = location.value;
    const get = spyOn(api, 'get').mockImplementation(async endpoint => {
      const [name, query] = endpoint.split('?');
      const node = NODES.find(({ id }) => name === `/nodes/${id}`);
      switch (name) {
        case path:
          return job;
        case `${path}/changes`:
          return changes();
        case `${path}/diff`: {
          const wanted = new URLSearchParams(query).get('path');
          const { files } = await changes();
          const file = files.find(
            (/** @type {any} */ item) => item.path === wanted
          );
          if (!file) {
            throw new ApiError(404, 'E_NOT_FOUND', `no file ${wanted}`);
          }
          return { ...file, binary: false, truncated: false, patch: PATCH };
        }
        case `${path}/usage`:
          return { totals: { records: 0 } };
        case `${path}/samples`:
          return { samples: [] };
        case `${path}/output`:
          return { text: 'Finished', next: 0 };
        case `/projects/${PROJECT.id}`:
          return PROJECT;
        case '/approvals':
          return { approvals: [] };
        default:
          return node ?? [];
      }
    });
    const post = spyOn(api, 'post').mockResolvedValue({ items: [] });
    status.value = /** @type {any} */ ({ node: { id: NODE } });
    navigate(`${path}?section=${section}`, { replace: true });

    return () => {
      window.history.replaceState(null, '', original);
      location.value = route;
      status.value = null;
      post.mockRestore();
      get.mockRestore();
    };
  };

/** @type {Meta<typeof JobPage>} */
export default {
  title: 'Pages/JobChanges',
  component: JobPage,
  args: { id: JOB.id },
  parameters: { layout: 'fullscreen' },
  render: args =>
    html`<article class="main"><${JobPage} ...${args} /></article>`,
};

/**
 * The commits, then every file with the first one's diff.
 *
 * @type {StoryObj<typeof JobPage>}
 */
export const Changes = {
  beforeEach: opened(),
  play: async ({ canvas, canvasElement }) => {
    const tab = await canvas.findByRole('tab', { name: 'Changes' });
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    const commits = await canvas.findByRole('list', { name: 'Commits' });
    await expect(within(commits).getAllByRole('listitem')).toHaveLength(2);
    const [last, first] = within(commits).getAllByRole('listitem');
    await expect(last).toHaveTextContent(
      /sum in cents and round once.*Robin Lee · 1 hour ago.*4f1c2ab/
    );
    await expect(first).toHaveTextContent('90ab12c');
    await waitFor(() =>
      expect(canvasElement.querySelectorAll('tr.add')).toHaveLength(3)
    );
    await userEvent.click(
      canvas.getByRole('treeitem', { name: /total & tax\.test\.ts/ })
    );
    const diff = await canvas.findByRole('region', {
      name: 'Diff of test/checkout/total & tax.test.ts',
    });
    await expect(diff).toHaveTextContent('from test/checkout.test.ts');
    await waitFor(() =>
      expect(api.get).toHaveBeenLastCalledWith(
        `/jobs/${JOB.id}/diff?path=test%2Fcheckout%2Ftotal%20%26%20tax.test.ts`,
        expect.anything()
      )
    );
    await expect(canvasElement).not.toHaveTextContent(/write/i);
    // Nothing is wider than the page: the diff scrolls in its own box.
    const { scrollWidth, clientWidth } = document.documentElement;
    await expect(scrollWidth).toBe(clientWidth);
  },
};

/**
 * The tabs of a job's page lead to its sections.
 *
 * @type {StoryObj<typeof JobPage>}
 */
export const Sections = {
  beforeEach: opened({ section: 'overview' }),
  play: async ({ canvas }) => {
    const overview = await canvas.findByRole('tabpanel', { name: 'Overview' });
    await expect(overview).toHaveTextContent('Last commit4f1c2ab');
    await userEvent.click(canvas.getByRole('tab', { name: /^Sub-jobs/ }));
    const related = await canvas.findByRole('tabpanel', { name: /^Sub-jobs/ });
    await expect(
      within(related).getByRole('button', { name: 'Oldest first' })
    ).toBeVisible();
    await userEvent.click(canvas.getByRole('tab', { name: 'Changes' }));
    await canvas.findByRole('list', { name: 'Commits' });
    await expect(canvas.getAllByRole('tabpanel')).toHaveLength(1);
  },
};

/**
 * The docked chat narrows the page in a wide window: the files are then above
 * the diff, which keeps the page's width.
 *
 * @type {StoryObj<typeof JobPage>}
 */
export const BesideTheChat = {
  beforeEach: opened(),
  render: args =>
    html`<article class="main" style="max-width: 37rem">
      <${JobPage} ...${args} />
    </article>`,
  play: async ({ canvas, canvasElement }) => {
    const lines = await canvas.findByRole('region', { name: /^Lines of/ });
    const files = /** @type {Element} */ (
      canvasElement.querySelector('.changes-files')
    );
    await expect(files.getBoundingClientRect().bottom).toBeLessThan(
      lines.getBoundingClientRect().top
    );
    await expect(lines.clientWidth).toBeGreaterThan(300);
  },
};

/**
 * An automatic fix that is compared with a newer target, with more than the
 * API lists.
 *
 * @type {StoryObj<typeof JobPage>}
 */
export const ManyCommits = {
  beforeEach: opened({
    changes: async () => ({
      ...CHANGES,
      note: 'Compared with the target branch, so earlier rounds can show too. This job merged another branch, so changes from that branch are listed too.',
      commits: Array.from({ length: 100 }, (_, i) => ({
        ...CHANGES.commits[i % 2],
        author: i === 2 ? 'A bot with a very long name '.repeat(3) : 'Robin',
        sha: String(i).padStart(40, '7'),
        subject:
          i === 1
            ? 'fix(checkout): keep the total of a basket that mixes prices with and without VAT, from two shops, with a voucher and a gift card'
            : `fix(checkout): step ${100 - i}`,
        at: Date.now() - (i + 1) * HOUR,
      })),
      commitsTruncated: true,
      files: Array.from({ length: 1000 }, (_, i) => ({
        ...FILES[i % 2],
        path: `src/basket-${Math.floor(i / 20)}/item-${i}.ts`,
      })),
      filesTruncated: true,
    }),
  }),
  play: async ({ canvas, canvasElement }) => {
    const note = await canvas.findByText(/^Compared with the target branch/);
    await expect(note).toBeVisible();
    // Long lists scroll in their own boxes.
    for (const name of ['.commit-list', '.changes-files .disclosure-body']) {
      const box = /** @type {Element} */ (canvasElement.querySelector(name));
      await expect(box.clientHeight).toBeLessThan(box.scrollHeight);
      await expect(box.clientHeight).toBeLessThan(window.innerHeight);
    }
    await expect(
      canvas.getByText('Only the 100 newest commits are listed.')
    ).toBeVisible();
    await expect(
      canvas.getByText('Only the first 1,000 files are listed.')
    ).toBeVisible();
  },
};

/**
 * Commits that undo each other leave no file changed.
 *
 * @type {StoryObj<typeof JobPage>}
 */
export const NoFiles = {
  beforeEach: opened({ changes: async () => ({ ...CHANGES, files: [] }) }),
  play: async ({ canvas }) => {
    const empty = await canvas.findByText('No files changed');
    await expect(empty).toBeVisible();
  },
};

/**
 * The node no longer has the commits.
 *
 * @type {StoryObj<typeof JobPage>}
 */
export const Unreadable = {
  beforeEach: opened({
    changes: async () => {
      throw new ApiError(
        409,
        'E_CONFLICT',
        'This job ran on hive-east, but Git could not read its changes there. The commits may be gone, or too large to compare.'
      );
    },
  }),
  play: async ({ canvas }) => {
    const alert = await canvas.findByRole('alert');
    await expect(alert).toHaveTextContent(
      /^Could not load the changesThis job ran on hive-east, but Git could not read its changes there\./
    );
    await expect(
      within(alert).getByRole('button', { name: 'Try again' })
    ).toBeVisible();
  },
};

/**
 * Finished jobs stay when their project is removed. Trying again is no use.
 *
 * @type {StoryObj<typeof JobPage>}
 */
export const ProjectRemoved = {
  beforeEach: opened({
    changes: async () => {
      throw new ApiError(404, 'E_NOT_FOUND', `project ${PROJECT.id} not found`);
    },
  }),
  play: async ({ canvas }) => {
    const reason = await canvas.findByText(
      "This job's project was removed, so its changes can no longer be shown."
    );
    await expect(reason).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: 'Try again' })
    ).toBeNull();
  },
};

/** @type {StoryObj<typeof JobPage>} */
export const Loading = {
  beforeEach: opened({ changes: () => new Promise(() => {}) }),
  play: async ({ canvas }) => {
    const loading = await canvas.findByText('Loading the commits…');
    await expect(loading).toBeInTheDocument();
  },
};

/**
 * A job another node ran has no Changes tab: its details link to the commit on
 * the Git host.
 *
 * @type {StoryObj<typeof JobPage>}
 */
export const RanElsewhere = {
  beforeEach: opened({ job: { ...JOB, leaseNode: 'n_job1' } }),
  play: async ({ canvas }) => {
    const link = await canvas.findByRole('link', { name: 'View commit' });
    await expect(link).toHaveAttribute('href', PROJECT.commitRoot + HEAD);
    await expect(canvas.getByRole('tab', { name: 'Overview' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    await expect(canvas.queryByRole('tab', { name: 'Changes' })).toBeNull();
  },
};

/**
 * A commit that is only on the node has no address on the host.
 *
 * @type {StoryObj<typeof JobPage>}
 */
export const RanElsewhereNotPushed = {
  beforeEach: opened({
    job: {
      ...JOB,
      leaseNode: 'n_job1',
      metadata: { ...JOB.metadata, commits: 1, pushed: false },
    },
  }),
  play: async ({ canvas }) => {
    // The link's address comes with the project.
    await canvas.findByText(PROJECT.name);
    const copy = await canvas.findByRole('button', { name: 'Copy commit' });
    await expect(copy).toBeVisible();
    await expect(
      canvas.queryByRole('link', { name: 'View commit' })
    ).toBeNull();
  },
};

/**
 * The merge queue's jobs hold the commits of others.
 *
 * @type {StoryObj<typeof JobPage>}
 */
export const MergeQueueJob = {
  beforeEach: opened({ job: { ...JOB, createdBy: 'merge-queue' } }),
  play: async ({ canvas }) => {
    await canvas.findByText(PROJECT.name);
    await expect(canvas.queryByRole('tab', { name: 'Changes' })).toBeNull();
    await expect(canvas.queryByText('Last commit')).toBeNull();
  },
};
