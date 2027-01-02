import { useState } from 'preact/hooks';

import { bulkQuantity } from '../../components/bulk-confirmation.mjs';
import { useBulkResults } from '../../components/bulk-results.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { LandingChange } from '../../components/landing-change.mjs';
import { NoteDialog } from '../../components/note-dialog.mjs';
import { api } from '../../lib/api.mjs';
import { headline, kindLabel, REVIEW_CHOICES } from '../../lib/approvals.mjs';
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
import { isAdmin } from '../../lib/rights.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @import { DecisionOption } from '../../lib/decision-options.mjs' */
/** @typedef {{label:string,action:'approve'|'deny'|'dismiss'|'review'|'choose',reviewChoice?:string,option?:string,type?:string,count?:number,withNote?:boolean}} Command */
/** @import { BulkResult } from '../../components/bulk-results.mjs' */

/** @param {any} row - Selected approval
 * @returns {DecisionOption[]} Explicit answers */
const options = row => (row.kind === DECISION_KIND ? row.detail.options : []);

/** @param {any} row - Selected approval
 * @param {Command} command - Shared decision
 * @returns {string|undefined} Why this person cannot take it for this row */
export const refusal = (row, { action, type, option }) => {
  if (action === 'approve' && row.approveDenied) {
    return row.approveDenied;
  }
  if (row.may && !allowed(row, { action, option })) {
    return row.kind === DECISION_KIND && action === 'deny'
      ? 'Choose one of the decision options'
      : 'Your roles don’t let you do this';
  }
  // What the server says of dismissing has weighed the landing already.
  if (action === 'dismiss' && row.may) {
    return;
  }
  if (action === 'approve') {
    return (
      row.detail?.landing &&
      (row.landingDenied ?? 'Choose Land tested commit for it instead')
    );
  }
  return mayChoose(row.landingDenied, type) ? undefined : row.landingDenied;
};

/**
 * @param {any} row - Pending approval with what the server says one `may` do
 * @param {{action:string, option?:string}} command - Shared decision
 * @returns {boolean} Whether the viewer may send it for this row
 */
function allowed({ may }, { action, option }) {
  if (action === 'choose') {
    return may.options.includes(option);
  }
  if (action === 'dismiss') {
    return may.dismiss;
  }
  return action === 'deny' ? may.deny : may.approve;
}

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
 * @returns {{ids:string[],skipped:{ref:string, reason?:string}[]}} What to submit and why not the rest */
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
  if (!rows.length) {
    return [];
  }
  /** @param {Command} command - Shared decision
   * @returns {Command[]} It, when the viewer may send it for some row */
  const some = command =>
    rows.some(row => !refusal(row, command)) ? [command] : [];
  const dismiss = offer(rows, { label: 'Dismiss selected', action: 'dismiss' });
  // Approving many at once is an owner's.
  const items = isAdmin()
    ? offer(rows, { label: 'Approve selected', action: 'approve' })
    : [];
  if (!rows.every(row => row.kind === DECISION_KIND)) {
    items.push(...some({ label: 'Reject selected', action: 'deny' }));
  }
  if (rows.every(row => row.kind === 'approval')) {
    for (const [reviewChoice, label] of REVIEW_CHOICES) {
      if (
        reviewChoice !== 'cancel' &&
        rows.every(row =>
          (row.detail?.choices ?? ['another', 'land']).includes(reviewChoice)
        )
      ) {
        items.push(...some({ action: 'review', reviewChoice, label }));
      }
    }
    items.push(...some({ label: 'Cancel loop', action: 'deny' }));
  }
  return [...items, ...sharedChoices(rows), ...dismiss];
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

/** @param {Command} command - Shared decision
 * @param {boolean} passkey - Whether this decision requires a passkey
 * @param {string} note - Draft included with the decision
 * @returns {Markup} Details of the decision
 */
function decisionNotes({ action, reviewChoice }, passkey, note) {
  return html`<div class="bulk-note">
    Decisions are final, and requests that fail checks stay open.
    ${action === 'approve' && ' Each request uses its default option.'}
    ${reviewChoice === 'land' && ' Accept the findings, file follow-ups and queue these exact commits. Required checks and landing approvals still apply.'}
    ${passkey && ' A passkey is required.'}
    ${note && html`<p class="data-string">Note: ${note}</p>`}
  </div>`;
}

/** @param {Command} command - Shared decision
 * @param {any[]} rows - Eligible for submission
 * @returns {boolean} Whether any of them needs a note for this choice */
const requiresNote = ({ option }, rows) =>
  rows.some(row => options(row).some(o => o.label === option && needsNote(o)));

/** A choice that can go either way is offered without a note and with one.
 * @param {Command} command - Shared decision
 * @param {any[]} rows - Selected approvals
 * @returns {Command[]} The ways to take it */
const ways = (command, rows) =>
  command.action !== 'choose' || requiresNote(command, rows)
    ? [command]
    : [
        command,
        { ...command, label: `${command.label} with a note`, withNote: true },
      ];

/** The shared note, written in its dialog only when a decision takes one.
 * @returns {{ask:(title:string, draft:string)=>Promise<boolean>, dialog:Markup|null}} What asks for it, answering whether to go on, and the dialog
 */
function useBatchNote() {
  const [asking, setAsking] = useState(
    /** @type {{title:string,draft:string,done:(go:boolean)=>void}|null} */ (
      null
    )
  );
  /** @param {string} title - The choice
   * @param {string} draft - Where its note is kept
   * @returns {Promise<boolean>} Whether a note was written and sent on */
  const ask = (title, draft) => {
    const { promise, resolve } = Promise.withResolvers();
    setAsking({ title, draft, done: resolve });
    return /** @type {Promise<boolean>} */ (promise);
  };
  /** @param {boolean} go - Whether to go on to the confirmation */
  const finish = go => {
    setAsking(null);
    asking?.done(go);
  };
  const dialog =
    asking &&
    html`<${NoteDialog}
      title=${asking.title}
      note=${requestDraft(asking.draft).text}
      onInput=${(/** @type {string} */ text) => requestDraft(asking.draft).setText(text)}
      onSubmit=${() => finish(true)}
      onClose=${() => finish(false)}
    />`;
  return { ask, dialog };
}

/** @param {Command} command - Shared decision
 * @param {any[]} rows - Eligible for submission
 * @param {ReturnType<typeof useBatchNote>['ask']} ask - Opens the note
 * @returns {Promise<(
 * {approved: string[]; decided?: never} |
 * {approved?: never; decided: string[]}
 * ) & {skipped: {id: string; reason: string}[]} | null>}
 * The bulk approval result, or null when no decision was sent
 */
async function submit(command, rows, ask) {
  const { action, reviewChoice, option, type, label, withNote } = command;
  const landing = type === 'land' || reviewChoice === 'land';
  const passkey = action === 'approve' || landing;
  const noted = Boolean(option) && (withNote || requiresNote(command, rows));
  const ids = rows.map(row => row.id);
  const draft = batchDraftKey(option, ids);
  if (noted) {
    const written = await ask(label, draft);
    if (!written) {
      return null;
    }
  }
  const note = noted ? requestDraft(draft).text.trim() : '';
  const confirmed = await confirmAction({
    title: `${label}?`,
    danger: true,
    confirmLabel: landing
      ? html`<${Icon} name="git-merge" />${label} ·
          ${bulkQuantity(rows.length, 'request')}`
      : `${label} · ${bulkQuantity(rows.length, 'request')}`,
    bulk: {
      description:
        action === 'dismiss'
          ? 'Dismiss these requests, cancelling held jobs and stopping the review loops that are waiting on them.'
          : 'Apply these decisions to eligible requests.',
      items: rows.map(row => ({
        title: row.title ?? row.ref,
        detail: html`${effect(row, command)}
        ${type === 'land' && html`<${LandingChange} change=${changeOf(row)} commits=${commitsOf(row)} />`}`,
      })),
    },
    body: decisionNotes(command, passkey, note),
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
    note: option ? note : undefined,
  });
  submitted.complete(result);
  return result;
}

/** @param {Command} command - Shared decision
 * @returns {string} Icon for the action */
function actionIcon({ action, type, reviewChoice }) {
  if (type === 'land' || reviewChoice === 'land') {
    return 'git-merge';
  }
  return ['deny', 'dismiss'].includes(action) ? 'close' : 'check';
}

/** @param {any[]} selected - Pending selection
 * @param {(command:Command)=>Promise<void>} run - Confirms and submits one
 * @returns {{label:string, icon:string, count:number|undefined, choice:boolean, run:()=>Promise<void>}[]} What the bar offers for it */
const barActions = (selected, run) =>
  commands(selected)
    .flatMap(command => ways(command, selected))
    .map(command => ({
      label: command.label,
      icon: actionIcon(command),
      count: command.count,
      choice: command.action === 'choose',
      /** Confirm and submit this decision.
       * @returns {Promise<void>} A promise that settles when the selected bulk
       * action finishes
       */
      run: () => run(command),
    }));

/** @type {Record<string,string>} */
const requestIcons = {
  land: 'git-merge',
  approval: 'eye',
  'review-cap': 'rerun',
  [DECISION_KIND]: 'question',
  'source.write': 'file',
  'queue.clear': 'queue',
  'updates.system': 'updates',
  'runner.job': 'runners',
  'node.files.fetch': 'download',
  'node.files.put': 'upload',
  'mcp.confirm': 'terminal',
  'mcp-server': 'integrations',
  'unsigned-skill': 'security',
  'issue.write': 'edit',
};

/** @param {any} row - Request before the pending list refreshes
 * @param {string} [reason] - Why it was skipped
 * @returns {BulkResult} The request as the person saw it */
function requestResult(row, reason) {
  const kind = row.detail?.landing ? 'land' : row.kind;
  return {
    ref: row.ref,
    title: row.title || headline(row.summary ?? '') || kindLabel(row.kind),
    icon: Object.hasOwn(requestIcons, kind) ? requestIcons[kind] : 'approvals',
    reason,
  };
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
  const { report, setResults } = useBulkResults('approval', 'decided', focus);
  const { selected } = bulk;
  const { ask, dialog } = useBatchNote();
  /** @param {Command} command - Confirm the snapshot once, preserving local drafts. */
  async function run(command) {
    const { ids, skipped } = eligible(command, selected);
    const reasons = new Map(skipped.map(item => [item.ref, item.reason]));
    if (!ids.length) {
      setResults(selected.map(row => requestResult(row, reasons.get(row.ref))));
      return;
    }
    const included = new Set(ids);
    const result = await submit(
      command,
      selected.filter(row => included.has(row.id)),
      ask
    );
    if (!result) {
      return;
    }
    const decided = new Set(result.approved ?? result.decided);
    for (const { id, reason } of result.skipped) {
      reasons.set(id, reason);
    }
    setResults(
      selected
        .filter(
          row =>
            decided.has(row.ref) || reasons.has(row.id) || reasons.has(row.ref)
        )
        .map(row =>
          requestResult(row, reasons.get(row.id) ?? reasons.get(row.ref))
        )
    );
    const moved = focusMoved();
    bulk.clear();
    await reload();
    if (!moved()) {
      focus();
    }
  }
  const actions = barActions(selected, run);
  return { actions, report: html`${report}${dialog}` };
}
