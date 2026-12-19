import { useState } from 'preact/hooks';
import { expect, userEvent, within, waitFor } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { ApprovalNotice } from '../../pages/job/approval-notice.mjs';
import { LogPanel, LogView } from '../../pages/job/log-view.mjs';
import { LogsPage } from '../../pages/logs.mjs';
import { WriteRow } from '../../pages/projects/writes-panel.mjs';
import { JobsTable } from '../../pages/queue.mjs';
import { RequestList } from '../../pages/requests.mjs';
import { JobHistory } from '../../pages/runners/kinds/github-runners.mjs';
import { TokenRow } from '../../pages/security/tokens-panel.mjs';
import { ApprovalCard } from '../approval-card.mjs';
import { ThreadItems } from '../chat/thread.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { PatchTable } from '../diff-view.mjs';
import { NodeCard } from '../node-card.mjs';
import { Pagination } from '../pagination.mjs';
import { PagingFooter, useOlderPages } from '../paging.mjs';
import { PersonCard } from '../people.mjs';
import { SearchPicker } from '../search-picker.mjs';
import { Skeleton } from '../skeleton.mjs';
import { TreeView } from '../tree-view.mjs';
import { DataTable } from '../ui.mjs';

export default {
  title: 'Lists/Loading',
  component: PagingFooter,
  subcomponents: {
    PersonCard,
    TreeView,
    RequestList,
    JobsTable,
    WriteRow,
    TokenRow,
    JobHistory,
  },
};

const now = Date.now();
const job = {
  id: 'j_demo',
  projectId: 'web',
  title: 'Verify deployment',
  provider: 'codex',
  position: 1,
  createdAt: now,
  finishedAt: now,
  attempts: 0,
  maxAttempts: 1,
};
const request = {
  id: 'rq_demo',
  title: 'Check release',
  fromLabel: 'Robin',
  updatedAt: now,
  text: 'Is the website ready?',
};
const person = {
  id: 'per_demo',
  name: 'Robin',
  identities: {},
  roles: ['owner'],
  permissions: { actions: [], projects: [] },
};
const write = {
  id: 'w_demo',
  projectId: 'website',
  jobId: 'j_demo',
  state: 'applied',
  changes: [],
  skipped: [],
  conflicts: [],
  updatedAt: now,
};
const approval = {
  id: 'ap_demo',
  ref: 'R2DN',
  kind: 'deploy',
  summary: 'Deploy the website',
  requestedBy: 'token:orchestrator:east',
  state: 'pending',
  createdAt: now,
  expiresAt: now + 3600000,
  detail: {},
};

/**
 * Shows the row layout at the initial, append, exhausted and failed boundaries.
 * @param {(index:number)=>any} rows - List fixture
 * @param {boolean} [up] - History grows upwards
 * @returns Story for the four states
 */
const states = (rows, up = false) => ({
  render: () =>
    html`<div class="stack">
      <h2>First load</h2>
      <${Skeleton} />
      ${['Loading next page', 'End of list', 'Error'].map((title, i) => {
        const footer = html`<${PagingFooter}
          up=${up}
          paging=${{ busy: i === 0, failed: i === 2, next: i === 1 ? null : 'cursor', message: '', load: () => {} }}
        />`;
        return html`<section class="stack">
          <h2>${title}</h2>
          ${up ? footer : null}${rows(i)}${up ? null : footer}
        </section>`;
      })}
    </div>`,
});
/** @param {(index:number)=>any} rows - Example records */
const records = rows => ({
  render: () =>
    html`${rows(0)}<${Pagination}
        page=${2}
        size=${50}
        total=${340}
        change=${() => {}}
      />`,
});
/** @type {import('@storybook/preact-vite').StoryObj<typeof JobsTable>} */
export const ActiveQueue = {
  render: () =>
    html`<${JobsTable}
        active
        list=${[{ ...job, state: 'queued', model: 'gpt-6.3-astra', kind: 'review', priority: 2 }]}
        projects=${[]}
      /><${ConfirmHost} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const menu = canvas.queryByRole('button', {
      name: `Actions for ${job.title}`,
    });
    if (menu) {
      await userEvent.click(menu);
    }
    const cancel = canvas.getByRole('button', { name: `Cancel ${job.title}` });
    cancel.focus();
    const hint = await canvas.findByRole('tooltip', { name: 'Cancel' });
    await expect(hint).toBeVisible();
    await userEvent.keyboard('{Enter}');
    const dialog = await within(document.body).findByRole('dialog', {
      name: `Cancel “${job.title}”?`,
    });
    await expect(
      within(dialog).getByRole('button', { name: 'Cancel job' })
    ).toBeVisible();
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' })
    );
  },
};

/**
 * @param {string} action - Editor to open from the first row
 * @param {boolean} scroll - Scroll the row away or press Escape with the menu open
 * @returns {import('@storybook/preact-vite').StoryObj<typeof JobsTable>} The phone interaction
 */
const queueDialog = (action, scroll) => ({
  parameters: {
    viewport: {
      options: {
        phone: {
          name: 'Phone',
          styles: { width: '390px', height: '844px' },
          type: 'mobile',
        },
      },
    },
  },
  globals: { viewport: { value: 'phone', isRotated: false } },
  render: () =>
    html`<${JobsTable}
      active
      projects=${[]}
      list=${Array.from({ length: 35 }, (_, i) => ({
        ...job,
        id: `j_${i}`,
        title: `Job ${i + 1}`,
        position: i + 1,
        state: 'queued',
        priority: 0,
      }))}
    />`,
  play: async ({ canvasElement }) => {
    const row = /** @type {HTMLElement} */ (
      canvasElement.querySelector('tbody tr')
    );
    const first = within(row);
    const menu = first.getByRole('button', { name: 'Actions for Job 1' });
    await userEvent.click(menu);
    await userEvent.click(first.getByTitle(action));
    const dialog = first.getByRole('dialog');
    if (!(dialog instanceof HTMLDialogElement)) {
      throw new Error('Expected a native dialog');
    }
    await expect(dialog.matches(':modal')).toBe(true);
    if (scroll) {
      try {
        window.scrollBy(0, row.getBoundingClientRect().bottom + 100);
        await waitFor(() =>
          expect(menu).toHaveAttribute('aria-expanded', 'false')
        );
        await expect(row.getBoundingClientRect().bottom).toBeLessThan(0);
        await expect(dialog.getBoundingClientRect().width).toBeGreaterThan(0);
        await expect(dialog).toBeVisible();
        await userEvent.click(
          within(dialog).getByRole('button', { name: 'Cancel' })
        );
      } finally {
        window.scrollTo(0, 0);
      }
    } else {
      // Synthetic key events need the browser's default close request.
      const escape = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      if (document.activeElement?.dispatchEvent(escape)) {
        dialog.requestClose();
      }
    }
    await waitFor(() =>
      expect(document.querySelector('dialog:modal')).toBeNull()
    );
    menu.focus();
    await expect(menu).toHaveFocus();
  },
});

export const ScrollWithPriority = queueDialog('Priority', true);
export const ScrollWithModel = queueDialog('Model', true);
export const EscapeFromPriority = queueDialog('Priority', false);
export const EscapeFromModel = queueDialog('Model', false);

export const HistoryQueue = records(
  () =>
    html`<${JobsTable}
      active=${false}
      list=${[{ ...job, state: 'succeeded' }]}
      projects=${[]}
    />`
);
export const OpenRequests = records(
  () => html`<${RequestList} items=${[request]} status="open" />`
);
export const ClosedRequests = records(
  () => html`<${RequestList} items=${[request]} status="closed" />`
);
export const PendingApprovals = states(
  () => html`<${ApprovalCard} approval=${approval} />`
);
export const People = records(
  i =>
    html`<${PersonCard}
      person=${{ ...person, name: ['Robin', 'Alex', 'Kim'][i] }}
      access=${{ passkeys: [], invites: [] }}
      actions=${{}}
    />`
);
export const Nodes = {
  render: () =>
    html`<${NodeCard}
      node=${{ id: crypto.randomUUID(), name: 'Builder', health: 'ok', role: 'primary', version: '0.3.0', jobCapacity: 2 }}
    />`,
};
export const Tokens = records(
  () =>
    html`<${DataTable}
      caption="Tokens"
      columns=${['Label', 'Role', 'Created', 'Last used', 'Expires', 'Actions']}
      ><${TokenRow}
        token=${{ id: 'tk_demo', label: 'Monitor', role: 'read', createdAt: now }}
        names=${new Map()}
    /><//>`
);
export const Writes = states(
  () =>
    html`<${DataTable}
      caption="Writes"
      columns=${['State', 'Project', 'Job', 'Files', 'Outcome', 'Updated']}
      ><${WriteRow} write=${write} projects=${new Map()}
    /><//>`
);
export const RunnerJobs = states(
  () =>
    html`<${JobHistory}
      jobs=${[{ startedAt: now, slot: 1, workflow: 'Checks', result: 'passed' }]}
    />`
);
export const Transcript = states(
  i =>
    html`<${LogPanel}
      kind=${['output', 'log', 'setup'][i]}
      status="Finished"
      text="All checks passed."
    />`,
  true
);
export const Chat = states(
  () =>
    html`<ol class="chat-list">
      <${ThreadItems}
        messages=${[{ id: 1, direction: 'out', kind: 'text', text: 'All checks passed.', parts: [], createdAt: now }]}
      />
    </ol>`,
  true
);
export const Diff = states(
  () =>
    html`<${PatchTable} path="index.html" patch=${'@@ -1 +1 @@\n-old\n+new'} />`
);
export const Repositories = states(
  () =>
    html`<${SearchPicker}
      label="Repository"
      listLabel="Repositories"
      options=${[{ id: 'site' }]}
      query=""
      renderOption=${() => 'acme/site'}
    />`
);

export const JobApprovals = states(
  () => html`<${ApprovalNotice} approvals=${[approval]} />`
);
export const Files = states(
  () =>
    html`<${TreeView}
      label="Changed files"
      closed=${new Set()}
      rows=${[{ level: 1, position: 1, size: 1, node: { kind: 'file', path: 'site.html', name: 'site.html', file: { status: 'modify' } } }]}
    />`
);

/** @type {import('@storybook/preact-vite').StoryObj<typeof LogView>} */
export const ScrollUp = {
  render: () => html`<${LogView} jobId="demo" kind="output" active=${false} />`,
  beforeEach: () => {
    const real = globalThis.fetch;
    globalThis.fetch = async input => {
      const url = new URL(String(input), location.href);
      return Response.json(
        url.searchParams.get('before') === '100'
          ? { text: 'Earlier output\n'.repeat(100), next: 0 }
          : { text: 'Latest output\n'.repeat(100), next: 100 }
      );
    };
    return () => {
      globalThis.fetch = real;
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const box = await canvas.findByRole('region', { name: 'Agent output' });
    await waitFor(() => expect(box.scrollTop).toBeGreaterThan(0));
    box.scrollTop = 0;
    await canvas.findByText('No older entries');
    await expect(box.textContent).toContain('Earlier output');
    await expect(box.textContent).toContain('Latest output');
    await waitFor(() => expect(box.scrollTop).toBeGreaterThan(0));
  },
};

let liveStream = new EventTarget();

/** @type {import('@storybook/preact-vite').StoryObj<typeof LogView>} */
export const LiveTail = {
  render: () => html`<${LogView} jobId="live" kind="output" active />`,
  beforeEach: () => {
    const real = api.stream;
    api.stream = () => {
      liveStream = Object.assign(new EventTarget(), { close: () => {} });
      queueMicrotask(() =>
        liveStream.dispatchEvent(
          new MessageEvent('chunk', {
            data: JSON.stringify({
              text: 'Initial line\n'.repeat(500),
              next: 100,
            }),
          })
        )
      );
      return /** @type {EventSource} */ (liveStream);
    };
    return () => {
      api.stream = real;
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const box = await canvas.findByRole('region', { name: 'Agent output' });
    const follow = canvas.getByLabelText('Keep scrolled to the end');
    await waitFor(() => expect(box.scrollTop).toBeGreaterThan(0));
    const top = box.scrollTop;
    liveStream.dispatchEvent(
      new MessageEvent('chunk', {
        data: JSON.stringify({ text: 'Live output\n' }),
      })
    );
    await waitFor(() => expect(box.scrollTop).toBeGreaterThan(top));
    await expect(follow).toBeChecked();
    await expect(box.textContent).toContain('Live output');
    box.scrollTop -= 100;
    await waitFor(() => expect(follow).not.toBeChecked());
  },
};

let searched = 0;

/** @type {import('@storybook/preact-vite').StoryObj<typeof LogsPage>} */
export const SparseLogs = {
  render: () => html`<${LogsPage} />`,
  beforeEach: () => {
    searched = 0;
    const real = globalThis.fetch;
    globalThis.fetch = async input => {
      const url = new URL(String(input), location.href);
      if (!url.pathname.endsWith('/logs')) {
        return Response.json({ nodes: [], projects: [] });
      }
      searched++;
      return Response.json(
        url.searchParams.get('before') === 'cursor-10'
          ? {
              entries: [
                {
                  id: 'e1',
                  at: Date.now(),
                  source: 'event',
                  category: 'jobs',
                  level: 'info',
                  type: 'older.result',
                  data: { message: 'Visible history' },
                },
              ],
              next: null,
            }
          : { entries: [], next: `cursor-${searched}` }
      );
    };
    return () => {
      globalThis.fetch = real;
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const more = await canvas.findByRole(
      'button',
      { name: 'Keep searching' },
      { timeout: 5000 }
    );
    await expect(
      canvas.getByText('Searched 10 pages without finding more entries')
    ).toBeVisible();
    await expect(searched).toBe(10);
    await userEvent.click(more);
    await canvas.findByText(/Visible history/);
    await expect(searched).toBe(11);
  },
};

/** Hold the response until both observer and keyboard have requested it. */
const PrefetchExample = () => {
  const [requests, setRequests] = useState(0);
  const [gate] = useState(() => Promise.withResolvers());
  const { items, paging } = useOlderPages(
    'queue',
    {
      items: Array.from({ length: 50 }, (_, id) => ({
        ...job,
        id: String(id),
        state: 'queued',
      })),
      next: 'older',
    },
    async () => {
      setRequests(n => n + 1);
      await gate.promise;
      return { items: [{ ...job, state: 'queued' }], next: null };
    }
  );
  return html`<button type="button" onClick=${() => gate.resolve(undefined)}>
      Finish page
    </button>
    <p>${requests} requests</p>
    <div class="change-scroll" role="region" aria-label="Queue" tabIndex="0">
      <${DataTable}
        caption="Job events"
        columns=${['Event', 'Job']}
        paging=${paging}
      >
        ${items.map(
          item =>
            html`<tr>
              <td>${item.state}</td>
              <td>${item.title}</td>
            </tr>`
        )}
      <//>
    </div>`;
};

/** @type {import('@storybook/preact-vite').StoryObj<typeof PrefetchExample>} */
export const Prefetch = {
  render: () => html`<${PrefetchExample} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const box = canvas.getByRole('region', { name: 'Queue' });
    const table = canvas.getByRole('table');
    const load = canvas.getByRole('button', { name: 'Load older' });
    const rows = table.querySelectorAll('.sk-row');
    await expect(rows).toHaveLength(4);
    await expect(rows[0].children.length).toBe(
      table.querySelectorAll('th').length
    );
    await expect(canvas.getByText('0 requests')).toBeVisible();
    box.scrollTop =
      table.getBoundingClientRect().bottom -
      box.getBoundingClientRect().bottom -
      550;
    await canvas.findByText('1 requests');
    await expect(
      table.getBoundingClientRect().bottom - box.getBoundingClientRect().bottom
    ).toBeGreaterThan(500);
    const top = box.scrollTop;
    load.click();
    load.click();
    await expect(table.querySelectorAll('.sk-row')).toHaveLength(4);
    canvas.getByText('Finish page').click();
    await canvas.findByText('No older entries');
    await expect(canvas.getByText('1 requests')).toBeVisible();
    await expect(table.querySelectorAll('.sk-row')).toHaveLength(0);
    await expect(box.scrollTop).toBe(top);
  },
};
