import { useState } from 'preact/hooks';

import { Modal } from '../../components/dialog.mjs';
import { DiffContent } from '../../components/diff-view.mjs';
import { Disclosure } from '../../components/disclosure.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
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

/** @param {number} count - Number of files with conflicts
 * @param {string} [target] - Branch named by the conflict reason
 * @returns {{title:string,label:string}} Dialog title and status button label */
function conflictTitle(count, target) {
  const countText = count
    ? ` in ${count} ${count === 1 ? 'file' : 'files'}`
    : '';
  const title = countText ? `Conflict${countText}` : 'Conflict repair';
  return {
    title,
    label: target ? `Conflicts with ${target}${countText}` : title,
  };
}

/** @param {{files:string[],byPath:Map<string,any[]>}} props - All recorded paths and their text conflicts
 * @returns {Markup} Each path, including files with no text hunks */
const ConflictFiles = ({ files, byPath }) =>
  files.map((path, index) => {
    const hunks = byPath.get(path);
    return hunks
      ? html`<${FileConflicts}
          key=${path}
          path=${path}
          hunks=${hunks}
          open=${index === 0}
        />`
      : html`<p key=${path}>
          <code>${path}</code> · No conflicting lines were recorded.
        </p>`;
  });

/** @param {{diff?:string,files:string[],byPath:Map<string,any[]>}} props - Recorded conflicts and result
 * @returns {Markup} Paths and resulting changes, if available */
const ConflictEvidence = ({ diff, files, byPath }) =>
  html`<${ConflictFiles} files=${files} byPath=${byPath} />
    ${diff && html`<${Result} diff=${diff} />`}
    ${!files.length && !diff && html`<p>No conflicting lines were recorded.</p>`}`;
/** @param {any[]} attempts - Agents that worked on the conflict
 * @returns {string} Who wrote answers that an earlier build got, if any */
function reusedFrom(attempts) {
  const writers = attempts.filter(a => a.status === 'recalled');
  return writers.length
    ? `Reused answers of ${writers.map(a => a.target).join(', ')}`
    : '';
}

/**
 * @param {{repair:any,target?:string,reason?:string}} props - Stored repair evidence of a queue entry
 * @returns {Markup} A button and dialog for inspecting repair conflicts
 */
export const RepairDetails = ({ repair, target, reason }) => {
  const [open, setOpen] = useState(false);
  const { report, attempts, stage } = repair;
  const hunks = report.hunks ?? [];
  const byPath = Map.groupBy(hunks, (/** @type {any} */ hunk) => hunk.path);
  const files = [...new Set([...byPath.keys(), ...(report.files ?? [])])];
  const status = stages[stage] ?? stage;
  const tone = stage === 'verified' ? 'ok' : 'info';
  const proposal = attempts.findLast((/** @type {any} */ a) =>
    ['proposed', 'accepted'].includes(a.status)
  );
  const automatic =
    !attempts.length &&
    files.length === byPath.size &&
    hunks.length &&
    hunks.every((/** @type {any} */ h) => h.resolution !== undefined);
  const { title, label } = conflictTitle(files.length, target);
  return html`<${Tooltip} content=${reason} toggleOnClick=${false} selectable>
      <button
        type="button"
        class="ghost small conflict-open"
        aria-haspopup="dialog"
        onClick=${() => setOpen(true)}
      >
        ${label} · ${status}
      </button>
    <//>
    <${Modal}
      wide="full"
      class="conflict-dialog"
      open=${open}
      title=${title}
      onClose=${() => setOpen(false)}
    >
      <div class="stack">
        <div class="row small" role="status">
          <${Badge} tone=${stage === 'parked' ? 'warn' : tone}>${status}<//>
          ${repair.approved && html`<${Badge} tone="ok">Approved<//>`}
          ${automatic ? 'Resolved by queue rules' : null}
          ${proposal && `Proposed by ${proposal.target}`}
          ${reusedFrom(attempts)}
        </div>
        ${reason && html`<p>${reason}</p>`}
        ${attempts.map((/** @type {any} */ a) => html`<p class="small muted">${a.target} · ${a.status} · ${compact(a.tokens ?? 0)} tokens · ${duration(a.duration ?? 0)}</p>`)}
        <${ConflictEvidence}
          diff=${report.diff}
          files=${files}
          byPath=${byPath}
        />
      </div>
    <//>`;
};
