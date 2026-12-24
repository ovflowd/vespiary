import { render } from 'preact';
import { expect, spyOn } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { retiringActions } from '../../lib/merge-reasons.mjs';
import { navigate } from '../../lib/router.mjs';

const HOUR = 3600000;
const now = Date.now();
const sha = 'e17ca239'.repeat(5);
const landed = '26dab488'.repeat(5);

export const longTitle =
  'Keep the selected project in the picker after navigation and handle very long branch names '.repeat(
    3
  );
export const longReport = `VespiaryError: BLOCKER: ${'both changes edit the same lines of src/features/project-picker/keyboard-navigation.mjs. '.repeat(8)}`;

/** Where an owner looks at everything a landing adds. */
export const landingChange = {
  host: 'GitHub',
  url: `https://github.com/example/dashboard/compare/${sha}...${landed}`,
};
export const landingCommits = { base: sha, head: landed };

/** @param {string} id - Reviewed job
 * @param {string} state - Stored state
 * @param {object} [extra] - Other fields
 * @returns {any} Entry as the API returns it */
export const entry = (id, state, extra = {}) => ({
  id,
  state,
  category:
    { waiting: 'Waiting', failed: 'Failed', 'unknown: verify': 'Failed' }[
      state
    ] ?? 'Landing',
  title: `Refresh the navigation ${id.replaceAll(/\D/g, '')}`.trim(),
  review: `${id}_review`,
  verdict: 'APPROVED',
  reviewedAt: now - 3 * HOUR,
  head: sha,
  priority: 0,
  depends: [],
  queuedBehind: 0,
  ...extra,
});

/** @param {string} id - Reviewed job
 * @param {string} state - Final state
 * @param {object} [extra] - Other fields
 * @returns {any} Entry that left the queue */
export const retired = (id, state, extra = {}) =>
  entry(id, state, {
    category: 'Retired',
    ...(state.startsWith('landed') && { candidate: landed }),
    // The API has no verdict for removed work.
    ...(state === 'removed' && { verdict: undefined }),
    ...extra,
  });

/** One entry per way to leave the queue, newest review first. */
export const outcomes = [
  retired('j_landed', 'landed', { title: 'Show build times' }),
  retired('j_equal', 'landed-equivalent', {
    title: 'Add a branch selector',
    reason: 'Target already contains the reviewed change',
  }),
  retired('j_replaced', 'superseded', {
    title: 'Polish the job filters',
    supersededBy: 'j_landed',
    reason: 'Replaced by j_landed',
  }),
  retired('j_removed', 'removed', {
    title: 'Update the setup guide',
    reason: 'VespiaryError: INTEGRATED\nEQUIVALENCE: COMPLETE',
  }),
  retired('j_dropped', 'retired', {
    title: 'Remember the last tab',
    reason: 'Reviewed branch moved',
  }),
];

/** Approved work the queue did not take. */
export const refused = [
  {
    id: 'j_manual',
    title: 'Fix the flaky checkout total test',
    reason: 'Enable automatic enrollment for this merge queue',
    at: now - HOUR / 12,
  },
  {
    id: 'j_dependent',
    title: longTitle,
    reason: 'Queue dependencies first',
    at: now - 5 * HOUR,
  },
];

/** @param {number} count - Retired entries
 * @returns {any[]} Rows whose review order differs from their retirement order */
export const manyRetired = count =>
  Array.from({ length: count }, (_, i) =>
    retired(`j_old_${i}`, i % 3 ? 'landed' : 'removed', {
      title: `Older change ${i}`,
      reviewedAt: now - (count - i) * HOUR,
      retiredHours: i + 1,
    })
  );

/** @param {any[]} entries - Rows of a queue
 * @param {object} [extra] - Queue settings
 * @returns {any} Queue as the API returns it */
export const lane = (entries, extra = {}) => ({
  key: 'lane',
  project: 'project',
  name: 'Dashboard',
  base: 'main',
  commitRoot: 'https://github.com/example/dashboard/commit/',
  checks: [['npm', 'test']],
  requireSignature: true,
  automatic: true,
  entries,
  ...extra,
});

/** @param {any[]} entries - Retired rows
 * @param {string} path - Audit request
 * @returns {{entries:any[],next:null}} The page the audit log would return */
const readAudit = (entries, path) => {
  const action = new URLSearchParams(path.split('?')[1]).get('action');
  return {
    entries: entries
      .filter(e => retiringActions[e.state] === action)
      .map((e, i) => ({
        id: `au_${e.id}`,
        at: now - (e.retiredHours ?? i + 1) * HOUR,
        actor: e.state === 'removed' ? 'passkey:Robin' : 'merge-queue',
        via: 'merge-queue',
        action,
        target: e.id,
        data: { base: 'main' },
      }))
      .toSorted((a, b) => b.at - a.at),
    next: null,
  };
};

/** Start a story on the merge queue's own URL with the default page size.
 * @param {HTMLElement} root - Story canvas
 * @param {any[]} entries - Rows the audit log knows
 * @param {string} [query] - Tab, page or linked entry
 * @returns {() => void} Cleanup */
export const openQueue = (root, entries, query = '') => {
  const real = api.get;
  const get = spyOn(api, 'get').mockImplementation(async (path, options) => {
    if (path.startsWith('/audit?')) {
      return readAudit(entries, path);
    }
    return path === '/people' ? { people: [] } : real(path, options);
  });
  const previous = window.location.hash;
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith('vespiary.rows.')) {
      localStorage.removeItem(key);
    }
  }
  navigate(`/queue?view=merge${query}`, { replace: true });
  return () => {
    // The renderer leaves the tree mounted, where its pager would keep
    // correcting the page in the shared URL.
    render(null, root);
    get.mockRestore();
    navigate(previous.slice(1) || '/', { replace: true });
  };
};

/** Neither the page, the table nor a cell may need sideways scrolling.
 * @param {HTMLElement} root - Story canvas */
export const expectNoOverflow = async root => {
  const page = document.documentElement;
  await expect(page.scrollWidth, 'page').toBeLessThanOrEqual(page.clientWidth);
  const cards = [...root.querySelectorAll('.merge-lane')];
  await expect(cards.length).toBeGreaterThan(0);
  // One assertion for all boxes: each awaited one is a step Storybook records, which made these the slowest stories.
  const outside = [];
  for (const card of cards) {
    const edge = card.getBoundingClientRect();
    for (const box of card.querySelectorAll(
      '.table-wrap, .page-scroll, .merge-toolbar, .filter-chips, .pagination, tbody :is(td, .merge-line)'
    )) {
      const rect = box.getBoundingClientRect();
      if (
        box.scrollWidth > box.clientWidth + 1 ||
        rect.right > edge.right + 0.5 ||
        rect.left < edge.left - 0.5
      ) {
        outside.push(
          `${box.className} in ${Math.round(edge.width)}px: ${box.textContent?.trim().slice(0, 60)}`
        );
      }
    }
  }
  await expect(outside).toEqual([]);
};
