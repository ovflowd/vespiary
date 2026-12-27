import { useState } from 'preact/hooks';

import { confirmAction } from '../../components/dialog.mjs';
import { LandingChange } from '../../components/landing-change.mjs';
import { Card } from '../../components/ui/card.mjs';
import { api } from '../../lib/api.mjs';
import { REVIEW_CHOICES } from '../../lib/approvals.mjs';
import { DECISION_KIND } from '../../lib/constants.mjs';
import {
  actionDescription,
  mayChoose,
  needsNote,
  opensOwnerDialog,
  optionLabel,
} from '../../lib/decision-options.mjs';
import { html } from '../../lib/html.mjs';
import { changeOf, commitsOf, isQuoted } from '../../lib/landing-change.mjs';
import { focusMoved } from '../../lib/list-focus.mjs';
import {
  batchDraft,
  batchDraftKey,
  partitionApprovalBatch,
  requestDraft,
} from '../../lib/request-drafts.mjs';
import { deniedReason, isAdmin } from '../../lib/rights.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @import { DecisionOption } from '../../lib/decision-options.mjs' */
/** @typedef {{label:string,action:'approve'|'deny'|'cancel'|'review'|'choose',reviewChoice?:string,option?:string,type?:string,count?:number}} Command */
/** @typedef {{ref:string, reason?:string}} Result */

/** @param {any} row - Selected approval
 * @returns {DecisionOption[]} Explicit answers */
const options = row => (row.kind === DECISION_KIND ? row.detail.options : []);

/** @param {any} row - Selected approval
 * @param {Command} command - Shared decision
 * @returns {string|undefined} Why this person cannot take it for this row */
const refusal = (row, { action, type }) => {
  if (action === 'approve') {
    return (
      row.detail?.landing &&
      (row.landingDenied ?? 'Choose Land tested commit for it instead')
    );
  }
  return mayChoose(row.landingDenied, type) ? undefined : row.landingDenied;
};

/** @param {any[]} rows - Snapshot across pages
 * @param {Command} command - Shared decision
 * @returns {Command[]} The decision with the rows it covers, or nothing if there are none */
const offer = (rows, command) => {
  const count = rows.filter(row => !refusal(row, command)).length;
  return count ? [{ ...command, count }] : [];
};

/** @param {any[]} rows - Snapshot across pages
 * @returns {Command[]} Options with the same effect on every row */
function sharedChoices(rows) {
  /** @type {Command[]} */
  const items = [];
  for (const { label, action } of options(rows[0])) {
    const type = action?.type;
    if (
      !opensOwnerDialog(action) &&
      // Each project's commands have to be read on their own card.
      type !== 'add_checks' &&
      rows.every(row =>
        options(row).some(o => o.label === label && o.action?.type === type)
      )
    ) {
      items.push(
        ...offer(rows, {
          action: 'choose',
          label: optionLabel({ label, action }, rows.some(isQuoted)),
          option: label,
          type,
        })
      );
    }
  }
  return items;
}

/** Leave out what this person cannot take or has an unsent note for.
 * @param {Command} command - Shared decision
 * @param {any[]} selected - Pending selection
 * @returns {{ids:string[],skipped:Result[]}} What to submit and why not the rest */
function eligible(command, selected) {
  const denied = selected.filter(row => refusal(row, command));
  const rest = selected.filter(row => !denied.includes(row));
  const { ids, skipped } = partitionApprovalBatch(
    new Map(rest.map(row => [row.id, row.ref]))
  );
  return {
    ids,
    skipped: [
      ...denied.map(row => ({
        ref: row.ref,
        reason: refusal(row, command),
      })),
      ...skipped,
    ],
  };
}

/** @param {any[]} rows - Snapshot across pages
 * @returns {Command[]} Only offer a named choice when its effect is shared. */
function commands(rows) {
  if (!rows.length || deniedReason('approve')) {
    return [];
  }
  /** @type {Command[]} */
  const items = rows.every(row => row.kind === DECISION_KIND)
    ? []
    : [{ label: 'Reject selected', action: 'deny' }];
  if (!isAdmin()) {
    return items;
  }
  items.unshift(
    ...offer(rows, { label: 'Approve selected', action: 'approve' })
  );
  if (
    rows.every(row => ![DECISION_KIND, 'approval', 'land'].includes(row.kind))
  ) {
    items.push({ label: 'Withdraw selected', action: 'cancel' });
  }
  if (rows.every(row => row.kind === 'approval')) {
    for (const [reviewChoice, label] of REVIEW_CHOICES) {
      if (
        reviewChoice !== 'cancel' &&
        rows.every(row =>
          (row.detail?.choices ?? ['another', 'land']).includes(reviewChoice)
        )
      ) {
        items.push({ action: 'review', reviewChoice, label });
      }
    }
    items.push({ label: 'Cancel loop', action: 'deny' });
  }
  return [...items, ...sharedChoices(rows)];
}

/** @param {any} row - Confirmed approval
 * @param {Command} command - Shared decision
 * @returns {string} The selected decision's consequence or the row's summary
 */
function effect(row, command) {
  const choice = options(row).find(o => o.label === command.option);
  if (choice) {
    return actionDescription(choice.action) || choice.consequence;
  }
  if (row.kind === 'approval') {
    return `${command.action === 'deny' ? 'Cancel loop' : command.label} · ${row.detail.head}`;
  }
  return row.summary;
}

/**
 * @param {{draft:string, required:boolean}} props - Where the shared note is kept and whether it must be filled
 * @returns {Markup} The batch note field with its required or optional label
 */
const BatchNote = ({ draft, required }) => {
  const [text, setText] = useState(() => requestDraft(draft).text);
  return html`<label
    >Note (${required ? 'required' : 'optional'})
    <textarea
      maxlength="4000"
      required=${required}
      value=${text}
      onInput=${(/** @type {Event} */ event) => {
        const input = /** @type {HTMLTextAreaElement} */ (event.currentTarget);
        setText(input.value);
        requestDraft(draft).setText(input.value);
        input.setCustomValidity(
          required && !input.value.trim()
            ? 'Write the note for this choice.'
            : ''
        );
      }}
    ></textarea>
  </label>`;
};

/** @param {Command} command - Shared decision
 * @param {any[]} rows - Eligible for submission
 * @returns {Promise<(
 * {approved: string[]; decided?: never} |
 * {approved?: never; decided: string[]}
 * ) & {skipped: {id: string; reason: string}[]} | null>}
 * The bulk approval result, or null when no decision was sent
 */
async function submit(command, rows) {
  const { action, reviewChoice, option, type, label } = command;
  const passkey = action === 'approve' || type === 'land';
  const required = rows.some(row =>
    options(row).some(o => o.label === option && needsNote(o))
  );
  const ids = rows.map(row => row.id);
  const draft = batchDraftKey(option, ids);
  const confirmed = await confirmAction({
    title: `${label} (${rows.length})?`,
    danger: true,
    confirmLabel: passkey ? 'Confirm with passkey' : 'Confirm',
    body: html`<p>
        Decisions cannot be undone. Requests that fail checks stay open.
      </p>
      ${action === 'approve' && html`<p>Each request uses its default option.</p>`}
      ${reviewChoice === 'land' && html`<p>Accept outstanding findings on these commits and record the minor ones as follow-ups. The merge queue still needs a fresh approved review of each.</p>`}
      <ul>
        ${rows.map(row => html`<li key=${row.id}><strong>${row.ref}</strong> ${effect(row, command)} ${type === 'land' && html`<${LandingChange} change=${changeOf(row)} commits=${commitsOf(row)} />`}</li>`)}
      </ul>
      ${option && html`<${BatchNote} draft=${draft} required=${required} />`}`,
  });
  if (!confirmed) {
    return null;
  }
  const submitted = batchDraft(option, ids);
  if (action === 'approve') {
    return api.post('/approvals/bulk-approve', { ids });
  }
  const result = await api.post('/approvals/bulk-decide', {
    ids,
    action,
    reviewChoice,
    option,
    note: submitted.note,
  });
  submitted.complete(result);
  return result;
}

/** @param {{selected:any[],clear:()=>void}} bulk - Pending selection
 * @param {()=>Promise<void>} reload - Refresh approvals
 * @param {()=>void} focus - Restore keyboard focus
 * @returns {{
 * actions: {label: string; icon: string; count: number | undefined; choice:
 * boolean; run: () => Promise<void>}[];
 * report: Markup
 * }} Bulk decision actions and their latest submission report
 */
export function useApprovalBatch(bulk, reload, focus) {
  const [results, setResults] = useState(/** @type {Result[]} */ ([]));
  const { selected } = bulk;
  /** @param {Command} command - Confirm the snapshot once, preserving local drafts. */
  async function run(command) {
    const selection = new Map(selected.map(row => [row.id, row.ref]));
    const { ids, skipped } = eligible(command, selected);
    if (!ids.length) {
      setResults(skipped);
      return;
    }
    const included = new Set(ids);
    const result = await submit(
      command,
      selected.filter(row => included.has(row.id))
    );
    if (!result) {
      return;
    }
    setResults([
      ...skipped,
      ...(result.approved ?? result.decided).map(
        (/** @type {string} */ ref) => ({ ref })
      ),
      ...result.skipped.map(
        (/** @type {{id:string,reason:string}} */ item) => ({
          ref: selection.get(item.id) ?? item.id,
          reason: item.reason,
        })
      ),
    ]);
    const moved = focusMoved();
    bulk.clear();
    await reload();
    if (!moved()) {
      focus();
    }
  }
  const actions = commands(selected).map(command => ({
    label: command.label,
    icon: ['deny', 'cancel'].includes(command.action) ? 'close' : 'check',
    count: command.count,
    choice: command.action === 'choose',
    /** Confirm and submit this decision.
     * @returns {Promise<void>} A promise that settles when the selected bulk
     * action finishes
     */
    run: () => run(command),
  }));
  const report =
    results.length > 0 &&
    html`<${Card} title="Decision results">
      <div role="status">
        <ul>
          ${results.map(({ ref, reason }) => html`<li key=${ref}><strong>${ref}</strong> ${reason ? `Skipped — ${reason}` : 'Decided'}</li>`)}
        </ul>
      </div>
      <button type="button" onClick=${() => setResults([])}>
        Dismiss results
      </button>
    <//>`;
  return { actions, report };
}
