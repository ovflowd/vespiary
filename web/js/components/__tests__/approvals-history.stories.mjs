import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { location as dashboardLocation, setQuery } from '../../lib/router.mjs';
import { HistoryView } from '../../pages/approvals/history.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const MINUTE = 60_000;

/** How many decided approvals the daemon holds in these stories. */
const TOTAL = 53;

const SUMMARIES = new Map([
  [0, 'Review branch. Choices: land, one more round, cancel.'],
  [7, 'push hotfix to main'],
  [51, '=branch "51" TOKEN=private_example'],
]);

/**
 * One decided approval, as GET /approvals answers it; a smaller `index` is
 * newer.
 *
 * @param {number} index - Its place, newest first
 * @returns {any} The approval
 */
const approval = index => ({
  id: `ap_${String(1000 - index).padStart(4, '0')}`,
  ref: `R${String(index).padStart(3, '0')}`,
  kind: index ? 'git.push' : 'approval',
  summary: SUMMARIES.get(index) ?? `push branch ${index}`,
  detail: index
    ? {}
    : { choice: 'another', head: 'a'.repeat(40), note: 'private note' },
  requestedBy: index ? 'token:orch' : 'review-autopilot',
  jobId: null,
  state: index === 52 ? 'denied' : 'approved',
  decidedBy: 'passkey:Linux PC',
  deciderPersonId: 'pe_01ma4x5v3pxxekvtdmf97q',
  decidedVia: 'dashboard',
  createdAt: Date.now() - (index + 2) * MINUTE,
  expiresAt: Date.now() + MINUTE,
  decidedAt: Date.now() - (index + 1) * MINUTE,
});

const ALL = Array.from({ length: TOTAL }, (_, index) => approval(index));

/**
 * GET /approvals as the daemon pages and filters it.
 *
 * @param {URL} url - The request's URL
 * @returns {any[]} The page
 */
const page = url => {
  const q = url.searchParams.get('q')?.toLowerCase() ?? '';
  const before = url.searchParams.get('before');
  const limit = Number(url.searchParams.get('limit') ?? 50);

  const state = url.searchParams.get('state');

  return ALL.filter(item => state === 'decided' || item.state === state)
    .filter(item => !q || item.summary.toLowerCase().includes(q))
    .filter(item => !before || item.id < before)
    .slice(0, limit);
};

/** @type {Meta<typeof HistoryView>} */
export default {
  title: 'Pages/ApprovalsHistory',
  component: HistoryView,
  args: { state: '' },
  // As on the page, which spaces the filters and the list.
  decorators: [story => html`<div class="stack">${story()}</div>`],
  beforeEach: ({ parameters }) => {
    const real = globalThis.fetch;
    globalThis.fetch = async input => {
      const url = new URL(String(input), location.href);
      if (url.pathname.endsWith('/api/v1/people')) {
        return Response.json({
          people: [
            { id: ALL[0].deciderPersonId, name: 'Claudio', roles: ['owner'] },
          ],
        });
      }
      if (!url.pathname.endsWith('/api/v1/approvals')) {
        return real(input);
      }

      const approvals = page(url).map(item =>
        parameters.expiredClock && item.ref === 'R001'
          ? {
              ...item,
              state: 'expired',
              decidedBy: null,
              deciderPersonId: null,
              decidedVia: null,
            }
          : item
      );
      return Response.json({ approvals });
    };

    return () => {
      globalThis.fetch = real;
    };
  },
};

/**
 * Reaching the sentinel loads the final decisions and removes the fallback.
 *
 * @type {StoryObj<typeof HistoryView>}
 */
export const LoadOlder = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const table = await canvas.findByRole('table');
    await waitFor(() =>
      expect(within(table).getAllByRole('row')).toHaveLength(51)
    );

    canvas.getByRole('button', { name: 'Load older' }).scrollIntoView();
    await waitFor(() =>
      expect(within(table).getAllByRole('row')).toHaveLength(TOTAL + 1)
    );
    await expect(
      canvas.queryByRole('button', { name: 'Load older' })
    ).not.toBeInTheDocument();
  },
};

/**
 * The search asks the daemon, so it finds decisions past the first page.
 *
 * @type {StoryObj<typeof HistoryView>}
 */
export const Search = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole('table');
    await userEvent.type(canvas.getByRole('searchbox'), 'hotfix');
    await waitFor(() => expect(canvas.getByText('R007')).toBeVisible());
    await waitFor(() =>
      expect(
        within(canvas.getByRole('table')).getAllByRole('row')
      ).toHaveLength(2)
    );
  },
};

/** @type {StoryObj<typeof HistoryView>} */
export const KeyboardFallback = {
  beforeEach: () => {
    const observer = globalThis.IntersectionObserver;
    Reflect.deleteProperty(globalThis, 'IntersectionObserver');
    return () => {
      globalThis.IntersectionObserver = observer;
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.clear(canvas.getByRole('searchbox'));
    const button = await canvas.findByRole('button', { name: 'Load older' });
    await expect(button).toBeVisible();
    button.focus();
    await userEvent.keyboard('{Enter}');
    const end = await canvas.findByText('No older entries');
    await expect(end).toHaveFocus();
  },
};

/** @type {StoryObj<typeof HistoryView>} */
export const Identities = {
  play: async ({ canvas }) => {
    const table = await canvas.findByRole('table');
    const [link] = await within(table).findAllByRole('link', {
      name: 'Claudio',
    });
    await expect(link.querySelector('svg')).toBeNull();
    await expect(link).toHaveAccessibleDescription(
      'owner · Passkey: Linux PC · via dashboard'
    );
    const row = /** @type {HTMLElement} */ (link.closest('tr'));
    // The name is not followed by a button on every row.
    await expect(within(row).queryByRole('button')).toBeNull();
    await expect(row).toHaveTextContent('Review loop decision');
    const cells = [...row.querySelectorAll('th > a, td')];
    for (const cell of cells) {
      await expect(cell.scrollWidth).toBeLessThanOrEqual(cell.clientWidth + 1);
    }
    // A requester's kind stays as typed, so it cannot pass for Vespiary's.
    await expect(canvas.getAllByText('git.push')[0]).toBeVisible();
    await expect(canvas.getByText('review autopilot')).toBeVisible();
  },
};

/** @type {StoryObj<typeof HistoryView>} */
export const HistoryToolbar = {
  play: async ({ canvas }) => {
    await canvas.findByText('Another round', {}, { timeout: 5000 });
    await expect(
      canvas.getByRole('button', { name: /^Export$/ })
    ).toBeEnabled();
    await expect(canvas.queryByRole('checkbox')).not.toBeInTheDocument();
    await expect(canvas.queryByText(/Choices:/)).not.toBeInTheDocument();
    const list = /** @type {HTMLElement} */ (
      canvas.getByRole('table').closest('.approval-history')
    );
    await expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
    const count = canvas.getByText('50 decisions so far');
    await expect(
      list.getBoundingClientRect().top - count.getBoundingClientRect().bottom
    ).toBeGreaterThan(8);
  },
};

/** @type {StoryObj<typeof HistoryView>} */
export const ExportMenu = {
  play: async ({ canvas }) => {
    await canvas.findByText('R001', {}, { timeout: 5000 });
    await userEvent.click(canvas.getByRole('button', { name: /^Export$/ }));
    const menu = canvas.getByRole('group', { name: 'Export format' });
    await expect(
      within(menu).getByRole('button', { name: 'Export CSV' })
    ).toBeVisible();
    await expect(
      within(menu).getByRole('button', { name: 'Export JSON' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof HistoryView>} */
export const Empty = {
  args: { state: 'expired' },
  play: async ({ canvas }) => {
    await canvas.findByText('No matching decisions');
    await expect(
      canvas.getByRole('button', { name: /^Export$/ })
    ).toBeDisabled();
    await expect(canvas.queryByRole('table')).not.toBeInTheDocument();
  },
};

/** @type {StoryObj<typeof HistoryView>} */
export const ExportMatching = {
  args: { state: 'approved' },
  beforeEach: () => {
    const q = dashboardLocation.value.query.get('q');
    setQuery({ q: 'branch' });
    return () => setQuery({ q });
  },
  play: async ({ canvas }) => {
    await canvas.findByText('R000', {}, { timeout: 5000 });
    await expect(canvas.queryByText('R007')).not.toBeInTheDocument();
    const blobs = /** @type {Blob[]} */ ([]);
    const create = URL.createObjectURL;
    const capture = spyOn(URL, 'createObjectURL').mockImplementation(blob => {
      if (blob instanceof Blob) {
        blobs.push(blob);
      }
      return create(blob);
    });
    const click = spyOn(
      HTMLAnchorElement.prototype,
      'click'
    ).mockImplementation(() => {});
    try {
      for (const format of ['JSON', 'CSV']) {
        await userEvent.click(canvas.getByRole('button', { name: /^Export$/ }));
        await userEvent.click(
          canvas.getByRole('button', { name: `Export ${format}` })
        );
        await waitFor(() =>
          expect(blobs).toHaveLength(format === 'JSON' ? 1 : 2)
        );
      }
      const json = await blobs[0].text();
      const rows = JSON.parse(json);
      await expect(rows).toHaveLength(51);
      await expect(rows[0]).toMatchObject({
        decision: 'approved',
        approvalId: ALL[0].id,
        request: ALL[0].summary,
        choice: 'Another round',
        requester: 'review autopilot',
        decider: 'Linux PC',
        decidedAt: new Date(ALL[0].decidedAt).toISOString(),
        sha: 'a'.repeat(40),
      });
      await expect(rows.at(-1).ref).toBe('R051');
      await expect(rows[1].requester).toBe('orch');
      await expect(json).not.toContain('private note');
      await expect(json).not.toContain('private_example');
      const csv = await blobs[1].text();
      await expect(csv.split('\r\n')).toHaveLength(52);
      await expect(csv).toContain('"R051"');
      await expect(csv).toContain(`"'=branch ""51"" TOKEN=[redacted]"`);
      await expect(csv).not.toContain('"R052"');
      await expect(csv).not.toContain('"R007"');
    } finally {
      click.mockRestore();
      capture.mockRestore();
    }
  },
};

/**
 * An agent may call its request anything but Vespiary's own kinds, so its kind
 * shows as typed, at every width, and does not read like Vespiary's.
 *
 * @type {StoryObj<typeof HistoryView>}
 */
export const RequesterKind = {
  beforeEach: () => {
    const real = globalThis.fetch;
    const rows = ['source.write', 'write_back_files'].map((kind, index) => ({
      ...approval(index + 1),
      kind,
      summary: 'Land the reviewed work on the dashboard before the release',
    }));
    globalThis.fetch = async input =>
      String(input).includes('/approvals')
        ? Response.json({ approvals: rows })
        : real(input);
    return () => {
      globalThis.fetch = real;
    };
  },
  play: async ({ canvas }) => {
    const table = await canvas.findByRole('table');
    await expect(within(table).getAllByText('Write back files')).toHaveLength(
      1
    );
    await expect(within(table).getByText('Write back files')).toBeVisible();
    const typed = within(table).getByText('write_back_files');
    await expect(typed).toBeVisible();
    await expect(typed.tagName).toBe('CODE');
    // People type the reference in a chat, so it stays in one piece.
    const reference = within(table).getByText('R001');
    await expect(reference.getClientRects()).toHaveLength(1);
  },
};

/** @type {StoryObj<typeof HistoryView>} */
export const OutcomeClocks = {
  parameters: { expiredClock: true },
  play: async ({ canvas, canvasElement }) => {
    for (const [ref, outcome] of [
      ['R000', 'Approved'],
      ['R001', 'Expired'],
    ]) {
      const row = await canvas.findByRole('row', { name: new RegExp(ref) });
      const time = row.querySelector('time');
      if (!time) {
        throw new Error(`Missing decision clock for ${ref}`);
      }
      await userEvent.tab();
      time.focus();
      const tooltip = await within(canvasElement.ownerDocument.body).findByRole(
        'tooltip'
      );
      await expect(tooltip).toHaveTextContent(`${outcome} · `);
      await userEvent.keyboard('{Escape}');
    }
  },
};
