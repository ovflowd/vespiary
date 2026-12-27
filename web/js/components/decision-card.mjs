import { useState } from 'preact/hooks';

import { DEADLINE_TICK_MS } from '../lib/constants.mjs';
import { isShort, mayChoose, optionLabel } from '../lib/decision-options.mjs';
import { html } from '../lib/html.mjs';
import { isQuoted } from '../lib/landing-change.mjs';
import { approvalCount } from '../lib/merge-reasons.mjs';
import { decisionDraft } from '../lib/request-drafts.mjs';
import { useApprovalDetail, useOpened } from '../lib/use-approval-detail.mjs';
import { useTick } from '../lib/use-poll.mjs';
import { ApprovalRow } from './approval-card.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { ChannelProposal } from './channels/channel-proposal.mjs';
import { ChecksProposal } from './checks-proposal.mjs';
import {
  ChoiceForm,
  ChooseButton,
  Consequences,
  Note,
  useChoiceList,
} from './decision-choices.mjs';
import { QuotedText } from './landing-change.mjs';
import { ClampedMarkdown, Markdown } from './markdown.mjs';
import { Badge } from './ui/badge.mjs';

/** @import { OpenOne } from '../lib/use-approval-detail.mjs' */
/** @import { Markup } from '../types.d.ts' */
/** @import { DecisionDetail, DecisionOption } from '../lib/decision-options.mjs' */
/** @typedef {(option: DecisionOption, note: string) => Promise<boolean>} ChooseOption */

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
    return html`<p class="small decision-text">
      On expiry,
      ${detail.default ? html`<strong>${detail.default}</strong> is selected.` : 'the decision closes without a selection.'}
    </p>`;
  }
  const unanswered =
    state === 'expired' ? 'Expired without a selection.' : 'Withdrawn.';
  return html`<p class="decision-text">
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
 * @param {{detail:DecisionDetail, main:boolean, quoted:boolean, hasNote:boolean, choose?:(option:DecisionOption)=>Promise<void>, disabled:boolean, denied?:string|null, landingDenied?:string}} props - Short choices, whether the request is open and whether this person may land it
 * @returns {Markup} Markup for the action buttons, or no content when hidden.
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
  return html`<div
    class="row approval-actions decision-actions control-row"
    data-size="small"
  >
    ${hasNote && html`<span class="small">Note attached</span>`}
    ${options.map(
      option =>
        html`<${ActionButton}
          key=${option.label}
          onClick=${() => choose?.(option)}
          disabled=${disabled}
          denied=${denied}
          class=${
            main && detail.recommendation === option.label
              ? 'decision-option small primary'
              : 'decision-option small'
          }
          opensDialog
          title=${option.consequence}
          ><span>${optionLabel(option, quoted)}</span><//
        >`
    )}
  </div>`;
};

/** How an ended request reads in its row; a passed deadline says it already.
 * @param {{state:string}} props - The request's state
 * @returns {Markup} Markup for the badge, or no content.
 */
const Ended = ({ state }) =>
  state !== 'pending' &&
  state !== 'expired' &&
  html`<${Badge} plain>${stateLabels.get(state)}<//>`;

/** The row's way to answer: the button to the list, the short choices, or how
 * it ended.
 * @param {{state:string, list:false|undefined|'' | {of:string,expanded:boolean,onOpen:()=>void}, buttons:false|undefined|'' | Omit<Parameters<typeof Options>[0],'hasNote'|'denied'>, hasNote:boolean, denied?:string|null}} props - What this person may do now
 * @returns {Markup} Markup for the actions.
 */
const RowActions = ({ state, list, buttons, hasNote, denied }) => {
  if (list) {
    return html`<${ChooseButton}
      ...${list}
      hasNote=${hasNote}
      denied=${denied}
    />`;
  }
  if (buttons) {
    return html`<${Options}
      ...${buttons}
      hasNote=${hasNote}
      denied=${denied}
    />`;
  }
  return html`<${Ended} state=${state} />`;
};

/** What is being decided, and how it was if it has ended.
 * @param {{approval:any, quoted:boolean, waiting:Markup|null}} props - The request, who worded it and what shows until its text is there
 * @returns {Markup} Markup for the context and outcome.
 */
const Asked = ({ approval, quoted, waiting }) => {
  const { detail, state } = approval;
  return html`${waiting ?? (quoted ? html`<${QuotedText} text=${detail.context} />` : html`<${ClampedMarkdown} body=${detail.context} />`)}
    <${Proposals} approval=${approval} options=${detail.options} />
    ${detail.detected ? html`<p class="muted small">Created from the orchestrator’s message.</p>` : null}
    <${Outcome} state=${state} detail=${detail} />`;
};

/** The open request's choices: the list to pick from, or what each short
 * choice does with the note that goes along.
 * @param {{approval:any, body:{current:HTMLDivElement|null}, list:unknown, note:string, onNote:(note:string)=>void, choose:(option:DecisionOption)=>Promise<void>, answerable:boolean, quoted:boolean, denied?:string|null, landingDenied?:string}} props - The request and what this person may do with it
 * @returns {Markup} Markup for the choices.
 */
const Answer = ({ approval, body, list, answerable, ...props }) => {
  const { detail } = approval;
  const { note, onNote, quoted, denied } = props;
  if (list) {
    return html`<div ref=${body}>
      <${ChoiceForm} ...${props} detail=${detail} />
    </div>`;
  }
  return html`${answerable && mayAnswer(approval, denied) ? html`<${Note} note=${note} onInput=${onNote} />` : null}
  ${approval.state === 'pending' && html`<${Consequences} detail=${detail} quoted=${quoted} />`}`;
};

/**
 * @param {ChooseOption|undefined} onChoose - Sends a choice
 * @param {string} note - The draft note
 * @param {() => void} discard - Drops the draft once it is sent
 * @returns {{choose:(option:DecisionOption)=>Promise<void>, busy:boolean}} What a choice does and whether one is being sent
 */
const useChoose = (onChoose, note, discard) => {
  const [busy, setBusy] = useState(false);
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
  return { choose, busy };
};

/**
 * @param {any} approval - The request
 * @param {ChooseOption|undefined} onChoose - Sends a choice
 * @param {string|null|undefined} denied - Why this person cannot decide anything
 * @returns {{answerable:boolean, landingDenied?:string}} Whether it still takes
 * an answer and why this person may not approve its landing
 */
const standing = (approval, onChoose, denied) => {
  const answerable =
    approval.state === 'pending' &&
    approval.expiresAt > Date.now() &&
    Boolean(onChoose);
  return {
    answerable,
    landingDenied: answerable && !denied ? approval.landingDenied : undefined,
  };
};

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
  const { choose, busy } = useChoose(onChoose, note, discard);
  const { body, openList } = useChoiceList(opened, toggle);
  const detail = /** @type {DecisionDetail} */ (approval.detail);
  const quoted = isQuoted(approval);
  const { answerable, landingDenied } = standing(approval, onChoose, denied);
  const isList = answerable && !isShort(detail.options, quoted);
  const hasNote = !denied && !!note.trim();
  return html`<${ApprovalRow}
    approval=${approval}
    check=${check}
    title=${approval.summary}
    actions=${html`<${RowActions}
      state=${approval.state}
      list=${isList && { of: approval.ref, expanded: opened, onOpen: openList }}
      buttons=${
        answerable &&
        !isList && {
          detail,
          main: opened,
          quoted,
          choose,
          disabled: busy,
          landingDenied,
        }
      }
      hasNote=${hasNote}
      denied=${denied}
    />`}
    reason=${landingDenied}
    expanded=${opened}
    onToggle=${toggle}
  >
    <${Asked} approval=${approval} quoted=${quoted} waiting=${waiting} />
    <${Answer}
      approval=${approval}
      body=${body}
      list=${isList}
      note=${note}
      onNote=${edit}
      choose=${choose}
      answerable=${answerable}
      quoted=${quoted}
      denied=${denied}
      landingDenied=${landingDenied}
    />
  <//>`;
};
