import { useState } from 'preact/hooks';

import { SkeletonText } from '../components/skeleton.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { api } from './api.mjs';
import { html } from './html.mjs';
import { useResource } from './use-resource.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * An approval with its whole detail. A list leaves the long parts out and
 * names them in `omitted`. Fetch those parts and verify review branches
 * once the row opens.
 *
 * @param {any} approval - The approval as a list or its own page has it
 * @param {boolean} opened - Whether its row is open
 * @returns {{ approval: any, waiting: Markup | null }} The approval, and what
 * to show instead of its long parts until they are there
 */
export const useApprovalDetail = (approval, opened) => {
  const verify = approval.detail?.reviewBranchesPending === true;
  const partial = verify || approval.omitted?.length > 0;
  const wanted = partial && opened;
  const full = useResource(
    signal =>
      wanted
        ? api.get(`/approvals/${encodeURIComponent(approval.ref)}`, { signal })
        : Promise.resolve(null),
    [wanted, approval.ref, approval.state]
  );

  if (!partial) {
    return { approval, waiting: null };
  }

  if (full.data && (!verify || wanted)) {
    return {
      approval: {
        ...approval,
        detail: full.data.detail,
        ...(verify && { summary: full.data.summary }),
      },
      waiting: null,
    };
  }

  return {
    approval,
    waiting: full.error
      ? html`<${ErrorNotice} error=${full.error} retry=${full.reload} />`
      : wanted && html`<${SkeletonText} label="Loading details" />`,
  };
};

/**
 * Which request of a list is open. Only that one shows its main answer in the
 * main button's colour.
 *
 * @typedef {{ open: string | null, setOpen: (id: string | null) => void }} OpenOne
 */

/**
 * Whether a request is open, in a list that opens one at a time or on its own.
 *
 * @param {string} id - The approval's id
 * @param {{ list?: OpenOne, startOpen?: boolean }} place - Where it stands
 * @returns {[boolean, () => void]} Whether it is open, and what turns that
 */
export const useOpened = (id, { list, startOpen = false }) => {
  const [own, setOwn] = useState(startOpen);
  const open = list ? list.open === id : own;

  return [open, () => (list ? list.setOpen(open ? null : id) : setOwn(!open))];
};
