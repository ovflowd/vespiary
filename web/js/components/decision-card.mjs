import { useState } from 'preact/hooks';

import { DEADLINE_TICK_MS } from '../lib/constants.mjs';
import { html } from '../lib/html.mjs';
import { FROM_ORCHESTRATOR, isQuoted } from '../lib/landing-change.mjs';
import { approvalCount } from '../lib/merge-reasons.mjs';
import { decisionDraft } from '../lib/request-drafts.mjs';
import { useApprovalDetail, useOpened } from '../lib/use-approval-detail.mjs';
import { useTick } from '../lib/use-poll.mjs';
import { usePrefixedId } from '../lib/use-prefixed-id.mjs';
import { ApprovalRow } from './approval-card.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { ChannelProposal } from './channels/channel-proposal.mjs';
import { ChecksProposal } from './checks-proposal.mjs';
import { QuotedText } from './landing-change.mjs';
import { ClampedMarkdown, Markdown } from './markdown.mjs';
import { Badge } from './ui/badge.mjs';

/** @import { OpenOne } from '../lib/use-approval-detail.mjs' */
/** @import { Markup } from '../types.d.ts' */
/** @import { Proposal } from './channels/channel-proposal.mjs' */
/** @import { ProposedChecks } from './checks-proposal.mjs' */
/** @typedef {{label:string, consequence:string, action?:{type:string, connection?:string, integration?:string, workItem?:string, job?:string, sha?:string, target?:{provider:string,model?:string}} & Proposal & ProposedChecks}} DecisionOption */
/** @typedef {{context:string, options:DecisionOption[], recommendation?:string, default?:string, choice?:string,note?:string,detected?:boolean,landing?:object}} DecisionDetail */
/** @typedef {(option: DecisionOption, note: string) => Promise<boolean>} ChooseOption */

/** @param {DecisionOption['action']} action - Action behind a choice
 * @returns {boolean} Whether it opens a dialog that has to be finished first */
export const opensOwnerDialog = action =>
  ['reauthorize', 'accept_terms', 'connect_channel'].includes(
    action?.type ?? ''
  );

/**
 * @param {DecisionOption['action']} action - Daemon action behind a choice
 * @returns {string} A human-readable description of the operation the choice triggers.
 */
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

/** What a button or a dialog calls a choice. Words of the orchestrator are
 * quoted, and those of an option that lands work are Vespiary's own.
 * @param {Pick<DecisionOption,'label'|'action'>} option - The choice
 * @param {boolean} quoted - Whether the orchestrator worded the landing request
 * @returns {string} The button label with the wording appropriate to the request.
 */
export const optionLabel = ({ label, action }, quoted) => {
  if (action?.type === 'land') {
    return 'Land tested commit';
  }
  return quoted ? `“${label}”` : label;
};
/** Whoever may not approve a landing may not close the request for the others
 * either, but can still ask about it.
 * @param {string|undefined} landingDenied - Why this person may not approve it
 * @param {string|undefined} type - Effect of the choice
 * @returns {boolean} Whether the daemon would take the choice */
export const mayChoose = (landingDenied, type) =>
  !landingDenied || type === 'request_clarification';

/** @param {{detail:DecisionDetail,landingDenied?:string}} approval - Pending decision
 * @param {string|null} [denied] - Why this person cannot decide anything
 * @returns {boolean} Whether any option is left for a note to go with */
const mayAnswer = ({ detail, landingDenied }, denied) =>
  !denied &&
  detail.options.some(({ action }) => mayChoose(landingDenied, action?.type));

const stateLabels = new Map([
  ['approved', 'Answered'],
  ['expired', 'Expired'],
  ['cancelled', 'Withdrawn'],
]);

/**
 * @param {{state:string,detail:DecisionDetail}} props - Current decision and selection
 * @returns {Markup} Markup for the markdown, or no content when hidden.
 */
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
            ${detail.landing ? html`<p class="data-string">${detail.note}</p>` : html`<${Markdown} source=${detail.note} />`}`
        : null
    }`;
};

/**
 * @param {{note:string, onInput:(note:string)=>void}} props - Optional note
 * @returns {Markup} Markup for the field.
 */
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

/**
 * @param {{detail:DecisionDetail, main:boolean, quoted:boolean, hasNote:boolean, choose?:(option:DecisionOption)=>Promise<void>, disabled:boolean, denied?:string|null, landingDenied?:string}} props - Choices, their consequences, whether the request is open and whether this person may land it
 * @returns {Markup} Markup for the action button, or no content when hidden.
 */
const Options = ({
  detail,
  main,
  quoted,
  hasNote,
  choose,
  disabled,
  denied,
  landingDenied,
}) => {
  const options = detail.options.filter(({ action }) =>
    mayChoose(landingDenied, action?.type)
  );
  if (!options.length) {
    return null;
  }
  return html`<div class="row approval-actions control-row" data-size="small">
    ${hasNote && html`<span class="small">Note attached</span>`}
    ${options.map(option => html`<${ActionButton} key=${option.label} onClick=${() => choose?.(option)} disabled=${disabled} denied=${denied} class=${main && detail.recommendation === option.label ? 'small primary' : 'small'} opensDialog title=${option.consequence}>${optionLabel(option, quoted)}<//>`)}
  </div>`;
};

/**
 * @param {{detail:DecisionDetail,quoted:boolean}} props - Effects of each available choice, and whether the orchestrator worded them
 * @returns {Markup} Markup for the eyebrow.
 */
const Consequences = ({ detail, quoted }) =>
  html`<div>
    ${quoted && html`<p class="eyebrow">${FROM_ORCHESTRATOR}</p>`}
    <ul class="stack">
      ${detail.options.map(
        option =>
          html`<li key=${option.label}>
            <strong>${option.label}</strong>
            ${detail.recommendation === option.label && html`<${Badge} plain>Recommended<//>`}
            <p class="small">${option.consequence}</p>
            ${actionDescription(option.action) && html`<p class="small muted">${actionDescription(option.action)}</p>`}
          </li>`
      )}
    </ul>
  </div>`;

/** @param {{approval:{counted?:{name:string,at?:number}[],needed?:number},options:DecisionOption[]}} props - A decision and its choices
 * @returns {Markup} How far its approvals are, and what an agent proposes, for the owner to check */
const Proposals = ({ approval, options }) => {
  const count = approvalCount(approval);
  return html`${count ? html`<p class="muted small">${count}</p>` : null}
  ${options.map(({ action }) => action?.type === 'connect_channel' && html`<${ChannelProposal} action=${action} />`)}
  ${options.map(({ action }) => action?.type === 'add_checks' && html`<${ChecksProposal} action=${action} />`)}`;
};

/** @param {{approval: any, check?:Markup, onChoose?: ChooseOption, denied?:string|null, list?:OpenOne, startOpen?:boolean}} props - Decision and answer controls
 * @returns {Markup} Approval card with consequences and an optional note
 */
export const DecisionCard = ({
  approval: listed,
  check,
  onChoose,
  denied,
  ...place
}) => {
  useTick(DEADLINE_TICK_MS);
  const [opened, toggle] = useOpened(listed.id, place);
  const { approval, waiting } = useApprovalDetail(listed, opened);
  const { text: note, setText: edit, discard } = decisionDraft(approval.ref);
  const [busy, setBusy] = useState(false);
  const detail = /** @type {DecisionDetail} */ (approval.detail);
  const pending = approval.state === 'pending';
  const quoted = isQuoted(approval);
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

  const answerable = pending && approval.expiresAt > Date.now() && onChoose;
  const landingDenied =
    answerable && !denied ? approval.landingDenied : undefined;
  const actions = answerable
    ? html`<${Options}
        detail=${detail}
        main=${opened}
        quoted=${quoted}
        hasNote=${!denied && !!note.trim()}
        choose=${choose}
        disabled=${busy}
        denied=${denied}
        landingDenied=${landingDenied}
      />`
    : !pending &&
      approval.state !== 'expired' &&
      html`<${Badge} plain>${stateLabels.get(approval.state)}<//>`;
  return html`<${ApprovalRow}
    approval=${approval}
    check=${check}
    title=${approval.summary}
    actions=${actions}
    reason=${landingDenied}
    expanded=${opened}
    onToggle=${toggle}
  >
    ${waiting ?? (quoted ? html`<${QuotedText} text=${detail.context} />` : html`<${ClampedMarkdown} body=${detail.context} />`)}
    <${Proposals} approval=${approval} options=${detail.options} />
    ${detail.detected ? html`<p class="muted small">Created from the orchestrator’s message.</p>` : null}
    <${Outcome} state=${approval.state} detail=${detail} />
    ${answerable && mayAnswer(approval, denied) ? html`<${Note} note=${note} onInput=${edit} />` : null}
    ${pending && html`<${Consequences} detail=${detail} quoted=${quoted} />`}
  <//>`;
};
