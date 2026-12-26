import { useState } from 'preact/hooks';

import { Modal } from '../../components/dialog.mjs';
import { JobTitle } from '../../components/truncated-text.mjs';
import { html } from '../../lib/html.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { commonModel, RelationList } from './relation-list.mjs';

/** @import { Markup } from '../../types.d.ts' */
/**
 * @param {any} job - Current job
 * @returns {Array<(typeof job.stack)[number]>}
 * The chain of ancestor jobs in display order
 */
function parentChain(job) {
  const stack = new Map(
    /** @type {any[]} */ (job.stack ?? []).map(row => [row.id, row])
  );
  const ancestors = [];
  const seen = new Set([job.id]);
  const current = stack.get(job.id);
  let next = current?.relatedId;
  while (next && stack.has(next) && !seen.has(next)) {
    seen.add(next);
    const ancestor = stack.get(next);
    ancestors.push(ancestor);
    next = ancestor.relatedId;
  }
  return ancestors;
}

/** The job this one came from and the first of the chain. Every other related
 * job is in the Timeline card.
 * @param {{job:any}} props - Current job
 * @returns {Markup} Immediate parent context and links to ancestors, or null
 */
export function HeaderParents({ job }) {
  const [open, setOpen] = useState(false);
  const ancestors = parentChain(job);
  const [parent] = ancestors;
  const root = ancestors.at(-1);
  const middle = ancestors.slice(1, -1);
  if (!parent) {
    return null;
  }
  return html`<div
    class="job-header-context control-row small"
    data-size="small"
  >
    <span>Parent</span
    ><${JobTitle} job=${parent} href=${href(jobPath(parent.id))} />
    ${root !== parent && html`<span>Root</span><${JobTitle} job=${root} href=${href(jobPath(root.id))} />`}
    ${middle.length > 0 && html`<button type="button" aria-haspopup="dialog" aria-expanded=${open} onClick=${() => setOpen(true)}>${middle.length} more ${middle.length === 1 ? 'ancestor' : 'ancestors'}</button>`}
    <${Modal}
      open=${open}
      title="Parent chain"
      class="job-relations"
      onClose=${() => setOpen(false)}
    >
      <${RelationList} rows=${middle} model=${commonModel(middle)} />
    <//>
  </div>`;
}
