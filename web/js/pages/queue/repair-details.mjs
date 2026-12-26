import { useState } from 'preact/hooks';

import { Modal } from '../../components/dialog.mjs';
import { Disclosure } from '../../components/disclosure.mjs';
import { CodeBlock } from '../../components/markdown/code.mjs';
import { compact, duration } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @type {Record<string,string>} */
const stages = {
  parked: 'stopped, needs a person',
  verifying: 'checking the result',
  reviewing: 'in review',
  verified: 'resolved',
  replaying: 'trying again',
  regenerating: 'rebuilding generated files',
  checking: 'running checks',
};

/** @param {string} label - Which side
 * @param {string} text - Its lines
 * @returns {Markup} One side of a conflict */
const side = (label, text) =>
  html`<div>
    <h4>${label}</h4>
    <pre
      class="call-block"
      tabindex="0"
      aria-label=${label}
    ><code>${text || 'Nothing here'}</code></pre>
  </div>`;

/**
 * @param {{path:string,hunks:any[],open:boolean}} props - Conflicts of one file
 * @returns {Markup} An expandable file with its conflicting hunks
 */
const FileConflicts = ({ path, hunks, open }) =>
  html`<${Disclosure}
    open=${open}
    label=${`${path} · ${hunks.length} ${hunks.length === 1 ? 'conflict' : 'conflicts'}`}
  >
    ${hunks.map(
      hunk =>
        html`<div class="conflict-sides">
          ${side('On the target', hunk.main)}${side('In this work', hunk.incoming)}
          ${hunk.resolution === undefined ? null : side('Resolved as', hunk.resolution)}
        </div>`
    )}
  <//>`;

/**
 * @param {{repair:any}} props - Stored repair evidence of a queue entry
 * @returns {Markup} A button and dialog for inspecting repair conflicts
 */
export const RepairDetails = ({ repair }) => {
  const [open, setOpen] = useState(false);
  const { report, attempts, stage } = repair;
  const files = [
    ...Map.groupBy(report.hunks ?? [], (/** @type {any} */ hunk) => hunk.path),
  ];
  const status = stages[stage] ?? stage;
  const title = files.length
    ? `Conflict in ${files.length} ${files.length === 1 ? 'file' : 'files'}`
    : 'Conflict repair';
  return html`<button
      type="button"
      class="ghost small conflict-open"
      aria-haspopup="dialog"
      onClick=${() => setOpen(true)}
    >
      ${title} · ${status}
    </button>
    <${Modal} wide open=${open} title=${title} onClose=${() => setOpen(false)}>
      <div class="stack">
        <p class="muted">
          ${status.charAt(0).toUpperCase() + status.slice(1)}.
        </p>
        ${attempts.map((/** @type {any} */ a) => html`<p class="small muted">${a.target} · ${a.status} · ${compact(a.tokens ?? 0)} tokens · ${duration(a.duration ?? 0)}</p>`)}
        ${files.map(([path, hunks], index) => html`<${FileConflicts} key=${path} path=${path} hunks=${hunks} open=${files.length === 1 && index === 0} />`)}
        ${report.diff && html`<${CodeBlock} text=${report.diff} language="diff" />`}
        ${!files.length && !report.diff && html`<p>No conflicting lines were recorded.</p>`}
      </div>
    <//>`;
};
