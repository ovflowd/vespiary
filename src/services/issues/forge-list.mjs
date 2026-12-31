/** A repository's open issues, a page at a time. */

import { conflict } from '#core/errors.mjs';

import { normalize, pathFor, read } from './forge-items.mjs';

/** @import { IssueItem } from './types.d.ts' */
/** @typedef {Parameters<typeof read>[0]} Adapter */

const PAGE = 20;
/** GitHub's search gives no more than this. */
const SEARCHED_MAX = 1000;

/**
 * @param {any} row - A record
 * @returns {unknown} It without its text
 */
const slim = row => ({ ...row, body: undefined, description: undefined });

/**
 * A list shows no texts, and a page of long ones would be too large to keep,
 * so they are left out before that is judged.
 *
 * @param {any} answer - The host's records, or a search that holds them
 * @returns {unknown} It without their texts
 */
const trim = answer => {
  if (Array.isArray(answer)) {
    return answer.map(slim);
  }

  return Array.isArray(answer?.items)
    ? { ...answer, items: answer.items.map(slim) }
    : answer;
};

/**
 * @param {Adapter} adapter - Repository context
 * @param {{ q: string, page: number }} query - Search text and page
 * @returns {Promise<{ rows: unknown, more: boolean }>} The host's records
 */
const request = async ({ repo, request: ask }, { q, page }) => {
  const paged = { page: String(page), per_page: String(PAGE) };

  if (repo.host === 'github') {
    const text = q.replaceAll(/[^\p{L}\p{N}_. -]/gu, ' ').trim();
    const params = new URLSearchParams({
      q: `repo:${repo.path} is:issue is:open${text ? ` "${text}"` : ''}`,
      sort: 'updated',
      order: 'desc',
      ...paged,
    });
    const result = await ask(`/../search/issues?${params}`, { trim });
    const total = Math.min(Number(result?.total_count), SEARCHED_MAX);

    return { rows: result?.items, more: page * PAGE < total };
  }

  const params = new URLSearchParams(
    repo.host === 'gitlab'
      ? {
          state: 'opened',
          order_by: 'updated_at',
          sort: 'desc',
          ...(q && { search: q }),
          ...paged,
        }
      : { state: 'open', type: 'issues', q, limit: String(PAGE), ...paged }
  );
  const rows = await ask(
    `${pathFor(repo, 'issue', '').slice(0, -1)}?${params}`,
    { trim }
  );

  return { rows, more: Array.isArray(rows) && rows.length === PAGE };
};

/**
 * @param {Adapter} adapter - Repository context
 * @param {any} row - A record of the listing
 * @returns {IssueItem[]} It, when it is an open issue that may be shown
 */
const openIssue = (adapter, row) => {
  const key = String(row.iid ?? row.number ?? '');

  if (!/^[1-9]\d{0,14}$/.test(key)) {
    return [];
  }

  const item = normalize(adapter, { kind: 'issue', key }, row);

  return item?.kind === 'issue' && item.state === 'open' ? [item] : [];
};

/**
 * Lists open issues, or the one whose number was typed.
 *
 * @param {Adapter} adapter - Repository context
 * @param {{ q: string, page: number }} query - Search text and page
 * @returns {Promise<{ issues: IssueItem[], more: boolean }>} The page
 * @throws `E_CONFLICT` when the host lists nothing for this account
 */
export const listOpen = async (adapter, { q, page }) => {
  const number = /^#?([1-9]\d{0,14})$/.exec(q.trim())?.[1];

  if (number) {
    const item = await read(adapter, 'issue', number);
    const open = item?.kind === 'issue' && item.state === 'open';

    return { issues: open ? [item] : [], more: false };
  }

  const { rows, more } = await request(adapter, { q: q.trim(), page });

  if (!Array.isArray(rows)) {
    throw conflict(
      'The Git host did not list the issues. Check the Git account of this project.'
    );
  }

  return { issues: rows.flatMap(row => openIssue(adapter, row)), more };
};
