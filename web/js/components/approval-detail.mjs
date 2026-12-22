import { api } from '../lib/api.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { SkeletonText } from './skeleton.mjs';
import { ErrorNotice } from './ui.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * An approval with its whole detail. A list leaves the long parts out and
 * names them in `omitted`; they are fetched once its row opens.
 *
 * @param {any} approval - The approval as a list or its own page has it
 * @param {boolean} opened - Whether its row is open
 * @returns {{ approval: any, waiting: Markup | null }} The approval, and what
 * to show instead of its long parts until they are there
 */
export const useApprovalDetail = (approval, opened) => {
  const partial = approval.omitted?.length > 0;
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

  if (full.data) {
    return {
      approval: { ...approval, detail: full.data.detail },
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
