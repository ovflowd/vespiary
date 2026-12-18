import { expect, userEvent, waitFor, within } from 'storybook/test';

import { HistoryView } from '../../pages/approvals/history.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const MINUTE = 60_000;

/** How many decided approvals the daemon holds in these stories. */
const TOTAL = 53;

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
  kind: 'git.push',
  summary: index === 7 ? 'push hotfix to main' : `push branch ${index}`,
  requestedBy: 'token:orch',
  jobId: null,
  state: index % 3 ? 'approved' : 'denied',
  decidedBy: 'person:robin',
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

  return ALL.filter(item => !q || item.summary.includes(q))
    .filter(item => !before || item.id < before)
    .slice(0, limit);
};

/** @type {Meta<typeof HistoryView>} */
export default {
  title: 'Pages/ApprovalsHistory',
  component: HistoryView,
  args: { state: '' },
  beforeEach: () => {
    const real = globalThis.fetch;
    globalThis.fetch = async input => {
      const url = new URL(String(input), location.href);
      if (!url.pathname.endsWith('/api/v1/approvals')) {
        return real(input);
      }

      return Response.json({ approvals: page(url) });
    };

    return () => {
      globalThis.fetch = real;
    };
  },
};

/**
 * The newest page, then the older ones with "Load older", which goes away
 * once none is left.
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

    await userEvent.click(canvas.getByRole('button', { name: 'Load older' }));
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
