import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { DEADLINE_TICK_MS } from '../lib/constants.mjs';
import { mayChoose, optionLabel } from '../lib/decision-options.mjs';
import { html } from '../lib/html.mjs';
import { isQuoted } from '../lib/landing-change.mjs';
import { approvalCount } from '../lib/merge-reasons.mjs';
import { decisionDraft } from '../lib/request-drafts.mjs';
import { toastError } from '../lib/toast.mjs';
import { useApprovalDetail, useOpened } from '../lib/use-approval-detail.mjs';
import { useTick } from '../lib/use-poll.mjs';
import { ApprovalRow } from './approval-card.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { ChannelProposal } from './channels/channel-proposal.mjs';
import { ChecksProposal } from './checks-proposal.mjs';
import {
  ChoiceForm,
  ChooseButton,
  useChoiceList,
} from './decision-choices.mjs';
import { QuotedText } from './landing-change.mjs';
import { ClampedMarkdown, Markdown } from './markdown.mjs';
import { NoteDialog } from './note-dialog.mjs';
import { Badge } from './ui/badge.mjs';

/** @import { OpenOne } from '../lib/use-approval-detail.mjs' */
/** @import { Markup } from '../types.d.ts' */
/** @import { DecisionDetail, DecisionOption } from '../lib/decision-options.mjs' */
/** @typedef {(option: DecisionOption, note: string) => Promise<boolean>} ChooseOption */

const stateLabels = new Map([
  ['approved', 'Answered'],
  ['expired', 'Expired'],
  ['cancelled', 'Withdrawn'],
]);

/**
 * @param {{state:string,dismissed?:boolean,detail:DecisionDetail}} props - Current decision and selection
 * @returns {Markup} Markup for the markdown, or no content when hidden.
 */
const Outcome = ({ state, dismissed, detail }) => {
  if (state === 'pending') {
    return html`<p class="small decision-text">
      On expiry,
      ${detail.default ? html`<strong>${detail.default}</strong> is selected.` : 'the decision closes without a selection.'}
    </p>`;
  }
  let unanswered = dismissed ? 'Dismissed without an answer.' : 'Withdrawn.';
  if (state === 'expired') {
    unanswered = 'Expired without a selection.';
  }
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
 * @param {{onClick:()=>Promise<void>, disabled:boolean, denied?:string|null}} props - Closes the request without a choice
 * @returns {Markup} The button, set apart from the choices
 */
const Dismiss = ({ onClick, disabled, denied }) =>
  html`<${ActionButton}
    onClick=${onClick}
    disabled=${disabled}
    denied=${denied}
    class="small ghost"
    opensDialog
    title="Close it without answering. Nothing is approved"
    >Dismiss<//
  >`;

/** Who may not land a request may not be the one to close it for everybody,
 * so their caller passes nothing to do.
 * @param {(()=>Promise<void>)|undefined} onClick - Closes the request
 * @param {boolean} disabled - While a choice is being sent
 * @param {string|null|undefined} denied - Why this person cannot
 * @returns {Markup|null} The button, if there is anything it can do
 */
const dismissButton = (onClick, disabled, denied) =>
  onClick
    ? html`<${Dismiss}
        onClick=${onClick}
        disabled=${disabled}
        denied=${denied}
      />`
    : null;

/** How an ended request reads in its row; a passed deadline says it already.
 * @param {{state:string,dismissed?:boolean}} props - How the request stands
 * @returns {Markup} Markup for the badge, or no content.
 */
const Ended = ({ state, dismissed }) =>
  state !== 'pending' &&
  state !== 'expired' &&
  html`<${Badge} plain>${dismissed ? 'Dismissed' : stateLabels.get(state)}<//>`;

/** The row's way to answer: the button to the list, or how it ended.
 * @param {{state:string, dismissed?:boolean, list:false|{of:string,expanded:boolean,onOpen:()=>void}, hasNote:boolean, denied?:string|null, dismiss:Markup|null}} props - What this person may do now
 * @returns {Markup} Markup for the actions.
 */
const RowActions = ({ state, dismissed, list, hasNote, denied, dismiss }) =>
  list
    ? html`<${ChooseButton}
        ...${list}
        hasNote=${hasNote}
        denied=${denied}
        dismiss=${dismiss}
      />`
    : html`<${Ended} state=${state} dismissed=${dismissed} />`;

/** What is being decided, and how it was if it has ended.
 * @param {{approval:any, quoted:boolean, waiting:Markup|null}} props - The request, who worded it and what shows until its text is there
 * @returns {Markup} Markup for the context and outcome.
 */
const Asked = ({ approval, quoted, waiting }) => {
  const { detail, state } = approval;
  return html`${waiting ?? (quoted ? html`<${QuotedText} text=${detail.context} />` : html`<${ClampedMarkdown} body=${detail.context} />`)}
    <${Proposals} approval=${approval} options=${detail.options} />
    ${detail.detected ? html`<p class="muted small">Created from the orchestrator’s message.</p>` : null}
    <${Outcome}
      state=${state}
      dismissed=${approval.dismissed}
      detail=${detail}
    />`;
};

/** The open request's list of choices, to read only once it takes no answer.
 * @param {{body:{current:HTMLDivElement|null}, answerable:boolean, detail:DecisionDetail, quoted:boolean, choose:(option:DecisionOption)=>Promise<void>, write:(option:DecisionOption)=>void, denied?:string|null, landingDenied?:string}} props - The request and what this person may do with it
 * @returns {Markup} Markup for the list.
 */
const Answer = ({ body, answerable, denied, ...props }) =>
  html`<div ref=${body}>
    <${ChoiceForm}
      ...${props}
      denied=${answerable ? denied : (denied ?? 'This request takes no answer now.')}
    />
  </div>`;

/**
 * @param {ChooseOption|undefined} onChoose - Sends a choice
 * @param {() => void} discard - Drops the draft once an answer is sent
 * @returns {{choose:(option:DecisionOption, note?:string)=>Promise<void>, busy:boolean}} What a choice does and whether one is being sent
 */
const useChoose = (onChoose, discard) => {
  const [busy, setBusy] = useState(false);
  /** @param {DecisionOption} option - Choice activated by the owner
   * @param {string} [note] - The note written for it */
  const choose = async (option, note = '') => {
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

/** The note of one request, written in its dialog. The draft stays until the
 * card closes, as long as no answer took it.
 * @param {string} ref - The request
 * @param {boolean} opened - Whether its card is open
 * @param {ChooseOption|undefined} onChoose - Sends a choice
 * @param {boolean} quoted - Whether the orchestrator worded the landing request
 * @returns {{choose:(option:DecisionOption)=>Promise<void>, busy:boolean, note:string, write:(option:DecisionOption)=>void, dialog:Markup|null}} What sends a choice, what writes its note and the dialog for it
 */
const useNotedChoice = (ref, opened, onChoose, quoted) => {
  const { text: note, setText, discard } = decisionDraft(ref);
  const { choose, busy } = useChoose(onChoose, discard);
  const [writing, write] = useState(/** @type {DecisionOption|null} */ (null));
  const wasOpen = useRef(opened);
  useLayoutEffect(() => {
    if (wasOpen.current && !opened) {
      discard();
    }
    wasOpen.current = opened;
  }, [opened]);
  /** Go on to the confirmation with what was written. */
  const send = async () => {
    const option = writing;
    write(null);
    if (!option) {
      return;
    }
    try {
      await choose(option, note);
    } catch (error) {
      toastError(error);
    }
  };
  const dialog =
    writing &&
    html`<${NoteDialog}
      title=${optionLabel(writing, quoted)}
      note=${note}
      onInput=${setText}
      onSubmit=${send}
      onClose=${() => write(null)}
    />`;
  /** @param {DecisionOption} option - A choice
   * @returns {Promise<void>} Sends it with the attached note */
  const chooseNoted = option => choose(option, note);
  return { choose: chooseNoted, busy, note, write, dialog };
};

/**
 * @param {any} approval - The request
 * @param {ChooseOption|undefined} onChoose - Sends a choice
 * @param {string|null|undefined} denied - Why this person cannot decide anything
 * @returns {{answerable:boolean, landingDenied?:string, choosable:boolean}}
 * Whether it still takes an answer, why this person may not approve its landing
 * and whether any choice is left to them
 */
const standing = (approval, onChoose, denied) => {
  const answerable =
    approval.state === 'pending' &&
    approval.expiresAt > Date.now() &&
    Boolean(onChoose);
  const landingDenied =
    answerable && !denied ? approval.landingDenied : undefined;
  const choosable =
    answerable &&
    approval.detail.options.some((/** @type {DecisionOption} */ { action }) =>
      mayChoose(landingDenied, action?.type)
    );
  return { answerable, landingDenied, choosable };
};

/** @param {{approval:{counted?:{name:string,at?:number}[],needed?:number},options:DecisionOption[]}} props - A decision and its choices
 * @returns {Markup} How far its approvals are, and what an agent proposes, for the owner to check */
const Proposals = ({ approval, options }) => {
  const count = approvalCount(approval);
  return html`${count ? html`<p class="muted small">${count}</p>` : null}
  ${options.map(({ action }) => action?.type === 'connect_channel' && html`<${ChannelProposal} action=${action} />`)}
  ${options.map(({ action }) => action?.type === 'add_checks' && html`<${ChecksProposal} action=${action} />`)}`;
};

/** @param {{approval: any, check?:Markup, onChoose?: ChooseOption, onDismiss?: () => Promise<void>, denied?:string|null, list?:OpenOne, startOpen?:boolean}} props - Decision and answer controls
 * @returns {Markup} Approval card with its choices and, on request, a note
 */
export const DecisionCard = ({
  approval: listed,
  check,
  onChoose,
  onDismiss,
  denied,
  ...place
}) => {
  useTick(DEADLINE_TICK_MS);
  const [opened, toggle] = useOpened(listed.id, place);
  const { approval, waiting } = useApprovalDetail(listed, opened);
  const { body, openList } = useChoiceList(opened, toggle);
  const { detail } = /** @type {{detail:DecisionDetail}} */ (approval);
  const quoted = isQuoted(approval);
  const { choose, busy, note, write, dialog } = useNotedChoice(
    approval.ref,
    opened,
    onChoose,
    quoted
  );
  const { answerable, landingDenied, choosable } = standing(
    approval,
    onChoose,
    denied
  );
  const list = choosable && {
    of: approval.ref,
    expanded: opened,
    onOpen: openList,
  };
  const hasNote = !denied && !!note.trim();
  const dismiss = dismissButton(
    answerable && !landingDenied ? onDismiss : undefined,
    busy,
    denied
  );
  const act = { detail, quoted, choose, write, denied, landingDenied };
  const aside =
    approval.state === 'pending' &&
    html`<${Answer} ...${act} body=${body} answerable=${answerable} />`;
  return html`<${ApprovalRow}
      approval=${approval}
      check=${check}
      title=${approval.summary}
      actions=${html`<${RowActions}
        state=${approval.state}
        dismissed=${approval.dismissed}
        dismiss=${dismiss}
        list=${list}
        hasNote=${hasNote}
        denied=${denied}
      />`}
      reason=${landingDenied}
      expanded=${opened}
      onToggle=${toggle}
      aside=${aside}
    >
      <${Asked} approval=${approval} quoted=${quoted} waiting=${waiting} /> <//
    >${dialog}`;
};
