import { useState } from 'preact/hooks';

import { actionDescription } from '../../components/decision-card.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Card } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { DECISION_KIND } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { focusMoved } from '../../lib/list-focus.mjs';
import {
  batchDraft,
  batchDraftKey,
  partitionApprovalBatch,
  requestDraft,
} from '../../lib/request-drafts.mjs';
import { deniedReason, isAdmin } from '../../lib/rights.mjs';
import { signIn } from '../../lib/session.mjs';

/** @import { DecisionOption } from '../../components/decision-card.mjs' */
/** @typedef {{label:string,action:'approve'|'deny'|'cancel'|'review'|'choose',reviewChoice?:string,option?:string,type?:string}} Command */
/** @typedef {{ref:string, reason?:string}} Result */

const reviews = {
  another: 'Another round',
  three: 'Three more rounds',
  sweep: 'Class sweep',
  land: 'Accept findings and file follow-ups',
};

/** @param {any} row - Selected approval
 * @returns {DecisionOption[]} Explicit answers */
const options = row => (row.kind === DECISION_KIND ? row.detail.options : []);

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
  items.unshift({ label: 'Approve selected', action: 'approve' });
  if (
    rows.every(row => ![DECISION_KIND, 'approval', 'land'].includes(row.kind))
  ) {
    items.push({ label: 'Withdraw selected', action: 'cancel' });
  }
  if (rows.every(row => row.kind === 'approval')) {
    for (const [reviewChoice, label] of Object.entries(reviews)) {
      if (
        rows.every(row =>
          (row.detail?.choices ?? ['another', 'land']).includes(reviewChoice)
        )
      ) {
        items.push({ action: 'review', reviewChoice, label });
      }
    }
    items.push({ label: 'Cancel loop', action: 'deny' });
  }
  for (const { label, action } of options(rows[0])) {
    const type = action?.type;
    if (
      type !== 'reauthorize' &&
      type !== 'accept_terms' &&
      rows.every(row =>
        options(row).some(o => o.label === label && o.action?.type === type)
      )
    ) {
      items.push({ action: 'choose', label, option: label, type });
    }
  }
  return items;
}

/** @param {any} row - Confirmed approval
 * @param {Command} command - Shared decision */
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

/** @param {{draft:string, required:boolean}} props - Where the shared note is kept and whether it must be filled */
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
            ? 'Enter a clarification question.'
            : ''
        );
      }}
    ></textarea>
  </label>`;
};

/** @param {Command} command - Shared decision
 * @param {any[]} rows - Eligible for submission */
async function submit(command, rows) {
  const { action, reviewChoice, option, type, label } = command;
  const passkey = action === 'approve' || type === 'land';
  const required = type === 'request_clarification';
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
      ${reviewChoice === 'land' && html`<p>Accept outstanding findings on these commits and record MINOR follow-ups. The merge queue still needs a fresh approved review of each.</p>`}
      <ul>
        ${rows.map(row => html`<li key=${row.id}><strong>${row.ref}</strong> ${effect(row, command)}</li>`)}
      </ul>
      ${option && html`<${BatchNote} draft=${draft} required=${required} />`}`,
  });
  if (!confirmed) {
    return null;
  }
  const submitted = batchDraft(option, ids);
  if (passkey) {
    await signIn();
  }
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
 * @param {()=>void} focus - Restore keyboard focus */
export function useApprovalBatch(bulk, reload, focus) {
  const [results, setResults] = useState(/** @type {Result[]} */ ([]));
  const { selected } = bulk;
  /** @param {Command} command - Confirm the snapshot once, preserving local drafts. */
  async function run(command) {
    const selection = new Map(selected.map(row => [row.id, row.ref]));
    const { ids, skipped } = partitionApprovalBatch(selection);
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
    /** Confirm and submit this decision. */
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
