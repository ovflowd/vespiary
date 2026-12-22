import { useState } from 'preact/hooks';

import { DEADLINE_TICK_MS } from '../lib/constants.mjs';
import { useTick } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { decisionDraft } from '../lib/request-drafts.mjs';
import { ApprovalRow } from './approval-card.mjs';
import { useApprovalDetail } from './approval-detail.mjs';
import { ActionButton } from './buttons.mjs';
import { ClampedMarkdown, Markdown } from './markdown.mjs';
import { Badge, usePrefixedId } from './ui.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @typedef {{label:string, consequence:string, action?:{type:string, connection?:string, integration?:string, workItem?:string, job?:string, sha?:string, target?:{provider:string,model?:string}}}} DecisionOption */
/** @typedef {{context:string, options:DecisionOption[], recommendation?:string, default?:string, choice?:string,note?:string,detected?:boolean}} DecisionDetail */
/** @typedef {(option: DecisionOption, note: string) => Promise<boolean>} ChooseOption */

/** @param {DecisionOption['action']} action - Daemon action behind a choice */
export const actionDescription = action => {
  switch (action?.type) {
    case 'extend_review_cap':
      return `Adds one review round to ${action.workItem}.`;
    case 'cancel_review':
      return `Stops the review series for ${action.workItem}.`;
    case 'cancel':
      return `Cancels job ${action.job}.`;
    case 'resume':
      return `Queues job ${action.job} again.`;
    case 'set_model':
      return `Changes job ${action.job} to ${action.target?.provider}${action.target?.model ? ` / ${action.target.model}` : ''}.`;
    case 'land':
      return `Authorizes tested commit ${action.sha}.`;
    case 'reauthorize':
      return 'Opens the account credential dialog.';
    case 'accept_terms':
      return 'Opens the integration terms dialog.';
    default:
      return '';
  }
};

const stateLabels = new Map([
  ['approved', 'Answered'],
  ['expired', 'Expired'],
  ['cancelled', 'Withdrawn'],
]);

/** @param {{state:string,detail:DecisionDetail}} props - Current decision and selection */
const Outcome = ({ state, detail }) => {
  if (state === 'pending') {
    return html`<p class="small">
      On expiry,
      ${detail.default ? html`<strong>${detail.default}</strong> is selected.` : 'the decision closes without a selection.'}
    </p>`;
  }
  const unanswered =
    state === 'expired' ? 'Expired without a selection.' : 'Withdrawn.';
  return html`<p>
      <strong
        >${detail.choice ? `Selected: ${detail.choice}` : unanswered}</strong
      >
    </p>
    ${
      detail.note
        ? html`<p class="small">Note</p>
            <${Markdown} source=${detail.note} />`
        : null
    }`;
};

/** @param {{note:string, onInput:(note:string)=>void}} props - Optional note */
const Note = ({ note, onInput }) => {
  const id = usePrefixedId('decision-note');
  return html`<div class="field">
    <label for=${id}>Note (optional)</label>
    <textarea
      id=${id}
      rows="2"
      maxlength="4000"
      value=${note}
      onInput=${(/** @type {Event} */ event) => onInput(/** @type {HTMLTextAreaElement} */ (event.currentTarget).value)}
    ></textarea>
  </div>`;
};

/** @param {{detail:DecisionDetail, hasNote:boolean, choose?:(option:DecisionOption)=>Promise<void>, disabled:boolean, denied?:string|null}} props - Choices and their consequences */
const Options = ({ detail, hasNote, choose, disabled, denied }) =>
  html`<div class="row approval-actions control-row" data-size="small">
    ${hasNote && html`<span class="small">Note attached</span>`}
    ${detail.options.map(option => html`<${ActionButton} key=${option.label} onClick=${() => choose?.(option)} disabled=${disabled} denied=${denied} class=${detail.recommendation === option.label ? 'small primary' : 'small'} opensDialog title=${option.consequence}>${option.label}<//>`)}
  </div>`;

/** @param {{detail:DecisionDetail}} props - Effects of each available choice */
const Consequences = ({ detail }) =>
  html`<ul class="stack">
    ${detail.options.map(
      option =>
        html`<li key=${option.label}>
          <strong>${option.label}</strong>
          ${detail.recommendation === option.label && html`<${Badge} plain>Recommended<//>`}
          <p class="small">${option.consequence}</p>
          ${option.action && html`<p class="small muted">${actionDescription(option.action)}</p>`}
        </li>`
    )}
  </ul>`;

/** @param {{approval: any, check?:Markup, onChoose?: ChooseOption, denied?:string|null}} props - Decision and answer controls
 * @returns {Markup} Approval card with consequences and an optional note
 */
export const DecisionCard = ({ approval: listed, check, onChoose, denied }) => {
  useTick(DEADLINE_TICK_MS);
  const [opened, setOpened] = useState(false);
  const { approval, waiting } = useApprovalDetail(listed, opened);
  const { text: note, setText: edit, discard } = decisionDraft(approval.ref);
  const [busy, setBusy] = useState(false);
  const detail = /** @type {DecisionDetail} */ (approval.detail);
  const pending = approval.state === 'pending';
  const open = pending && approval.expiresAt > Date.now();
  /** @param {DecisionOption} option - Choice activated by the owner */
  const choose = async option => {
    setBusy(true);
    try {
      const submitted = await onChoose?.(option, note);
      if (submitted) {
        discard();
      }
    } finally {
      setBusy(false);
    }
  };

  const actions =
    open && onChoose
      ? html`<${Options}
          detail=${detail}
          hasNote=${!denied && !!note.trim()}
          choose=${choose}
          disabled=${busy}
          denied=${denied}
        />`
      : !pending &&
        approval.state !== 'expired' &&
        html`<${Badge} plain>${stateLabels.get(approval.state)}<//>`;
  return html`<${ApprovalRow}
    approval=${approval}
    check=${check}
    title=${approval.summary}
    actions=${actions}
    onOpen=${() => setOpened(true)}
  >
    ${waiting ?? html`<${ClampedMarkdown} body=${detail.context} />`}
    ${detail.detected ? html`<p class="muted small">Created from the orchestrator’s message.</p>` : null}
    <${Outcome} state=${approval.state} detail=${detail} />
    ${open && onChoose && !denied ? html`<${Note} note=${note} onInput=${edit} />` : null}
    ${pending && html`<${Consequences} detail=${detail} />`}
  <//>`;
};
