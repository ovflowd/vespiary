import { useState } from 'preact/hooks';

import { Modal } from '../../components/dialog.mjs';
import { DiffContent } from '../../components/diff-view.mjs';
import { Disclosure } from '../../components/disclosure.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { conflictLines } from '../../lib/conflict-lines.mjs';
import { compact, duration } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { replayPatches } from '../../lib/patch.mjs';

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

/** @import { Run } from '../../lib/conflict-lines.mjs' */

/** @param {Run[]} runs - Consecutive lines from the same source
 * @param {number} index - Version in the comparison
 * @returns {Markup} One column or stacked section */
const side = (runs, index) =>
  html`<section class="conflict-side">
    <h4>${['On the target', 'In this work', 'Resolved as'][index]}</h4>
    ${
      runs.length
        ? runs.map(
            ({ source, text }) =>
              html`<div class="conflict-run" data-source=${source}>
                ${index === 2 && source !== 'Both' && html`<strong>${source}</strong>`}
                <pre>${text}</pre>
              </div>`
          )
        : html`<p class="muted small">
            ${index === 2 ? 'All lines removed' : 'No lines'}
          </p>`
    }
  </section>`;

/** @param {{diff:string}} props - Result of the replay
 * @returns {Markup} Changes grouped by commit and file */
const Result = ({ diff }) =>
  html`<section class="stack conflict-result">
    <h3>Resulting diff</h3>
    ${replayPatches(diff).map(
      file =>
        html` ${file.commit && html`<strong>${file.commit}</strong>`}
          <div class="diff-view">
            <code class="diff-path">${file.path}</code>
            <div class="diff-body">
              <${DiffContent} diff=${file} path=${file.path} />
            </div>
          </div>`
    )}
  </section>`;

/**
 * @param {{path:string,hunks:any[],open:boolean}} props - Conflicts of one file
 * @returns {Markup} An expandable file with its conflicting hunks
 */
const FileConflicts = ({ path, hunks, open }) =>
  html`<${Disclosure}
    class="conflict-file"
    open=${open}
    label=${`${path} · ${hunks.length} ${hunks.length === 1 ? 'conflict' : 'conflicts'}`}
  >
    ${hunks.map(
      (hunk, i) =>
        html` <h3 class=${hunks.length > 1 ? 'small' : 'sr-only'}>
            Conflict ${i + 1} of ${hunks.length}
          </h3>
          <div
            class="conflict-sides"
            tabindex="0"
            role="group"
            aria-label=${`${path}, conflict ${i + 1}`}
          >
            ${conflictLines(hunk).map(side)}
          </div>`
    )}
  <//>`;

/** @param {string} stage - Stored conflict repair stage
 * @param {{state:string,text:string}} [work] - Current worker
 * @returns {{status:string,tone:'ok'|'info'|'warn'}} Label and tone for the conflict */
function repairStatus(stage, work) {
  if (stage === 'parked') {
    if (work && ['queued', 'leased', 'running'].includes(work.state)) {
      return { status: work.text, tone: 'info' };
    }
    return { status: stages.parked, tone: 'warn' };
  }
  return {
    status: stages[stage] ?? stage,
    tone: stage === 'verified' ? 'ok' : 'info',
  };
}

/**
 * @param {{repair:any,work?:{state:string,text:string}}} props - Repair evidence and its current worker
 * @returns {Markup} A button and dialog for inspecting repair conflicts
 */
export const RepairDetails = ({ repair, work }) => {
  const [open, setOpen] = useState(false);
  const { report, attempts, stage } = repair;
  const files = [
    ...Map.groupBy(report.hunks ?? [], (/** @type {any} */ hunk) => hunk.path),
  ];
  const { status, tone } = repairStatus(stage, work);
  const proposal = attempts.findLast((/** @type {any} */ a) =>
    ['proposed', 'accepted'].includes(a.status)
  );
  const automatic =
    !attempts.length &&
    files.length &&
    report.hunks.every((/** @type {any} */ h) => h.resolution !== undefined);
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
    <${Modal}
      wide="full"
      class="conflict-dialog"
      open=${open}
      title=${title}
      onClose=${() => setOpen(false)}
    >
      <div class="stack">
        <div class="row small" role="status">
          <${Badge} tone=${tone}>${status}<//>
          ${repair.approved && html`<${Badge} tone="ok">Approved<//>`}
          ${automatic ? 'Resolved by queue rules' : null}
          ${proposal && `Proposed by ${proposal.target}`}
        </div>
        ${attempts.map((/** @type {any} */ a) => html`<p class="small muted">${a.target} · ${a.status} · ${compact(a.tokens ?? 0)} tokens · ${duration(a.duration ?? 0)}</p>`)}
        ${files.map(([path, hunks], index) => html`<${FileConflicts} key=${path} path=${path} hunks=${hunks} open=${index === 0} />`)}
        ${report.diff && html`<${Result} diff=${report.diff} />`}
        ${!files.length && !report.diff && html`<p>No conflicting lines were recorded.</p>`}
      </div>
    <//>`;
};
