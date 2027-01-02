import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { landingRisk } from '../lib/approval-risk.mjs';
import { DEADLINE_TICK_MS } from '../lib/constants.mjs';
import { mayChoose, optionLabel } from '../lib/decision-options.mjs';
import { html } from '../lib/html.mjs';
import { isQuoted } from '../lib/landing-change.mjs';
import { approvalCount } from '../lib/merge-queue.mjs';
import { decisionDraft } from '../lib/request-drafts.mjs';
import { toastError } from '../lib/toast.mjs';
import { useApprovalDetail, useOpened } from '../lib/use-approval-detail.mjs';
import { useTick } from '../lib/use-poll.mjs';
import { ApprovalRow } from './approval-card.mjs';
import { RiskLine } from './approval-risk.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { ChannelProposal } from './channels/channel-proposal.mjs';
import { ChecksProposal } from './checks-proposal.mjs';
import {
  ChoiceForm,
  ChooseButton,
  useChoiceList,
} from './decision-choices.mjs';
import { Icon } from './icons.mjs';
import { QuotedText } from './landing-change.mjs';
import { ClampedMarkdown, Markdown } from './markdown.mjs';
import { NoteDialog } from './note-dialog.mjs';
import { Badge } from './ui/badge.mjs';

/** @import { OpenOne } from '../lib/use-approval-detail.mjs' */
/** @import { Markup } from '../types.d.ts' */
/** @import { DecisionDetail, DecisionOption } from '../lib/decision-options.mjs' */
/** @typedef {(option: DecisionOption, note: string) => Promise<boolean>} ChooseOption */

/**
 * Which options this viewer may choose, as the server's `may` lists them, and
 * why they may answer nothing.
 *
 * @param {{detail:DecisionDetail, may?:{options:string[]}}} approval - Decision
 * @param {string|null} [denied] - Why this person cannot decide anything
 * @returns {{mine:(option:DecisionOption)=>boolean, refused?:string|null}} The
 * test for one option and the reason
 */
const offerOf = ({ detail, may }, denied) => {
  /** @param {DecisionOption} option - A choice
   * @returns {boolean} Whether their roles give it to them */
  const mine = ({ label }) => !may || may.options.includes(label);
  const none = !detail.options.some(mine);
  return {
    mine,
    refused:
      denied ?? (none ? 'Your roles don’t let you answer this.' : undefined),
  };
};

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
  let unanswered = dismissed
    ? 'Dismissed without an answer.'
    : (detail.withdrawn ?? 'Withdrawn.');
  if (state === 'expired') {
    unanswered = 'Expired without a selection.';
  }
  const landed = detail.options.some(
    option => option.label === detail.choice && option.action?.type === 'land'
  );
  return html`<p class="decision-text">
      <strong
        >${landed && html`<${Icon} name="git-merge" /> `}${detail.choice ? `Selected: ${detail.choice}` : unanswered}</strong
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
    class="small icon ghost"
    label="Dismiss"
    opensDialog
    title="Close it without answering. Nothing is approved"
    ><${Icon} name="close"
  /><//>`;

/** Where the server says who may dismiss, only they are shown the button;
 * without its word, only whoever may land the work.
 * @param {any} approval - The request
 * @param {{onClick:(()=>Promise<void>)|undefined, landingDenied?:string, disabled:boolean, denied?:string|null}} given - What closes it, why this person may not land it and why the button is off
 * @returns {Markup|null} The button, if there is anything it can do
 */
const dismissButton = ({ may }, { onClick, landingDenied, ...props }) =>
  onClick && (may ? may.dismiss : !landingDenied)
    ? html`<${Dismiss} onClick=${onClick} ...${props} />`
    : null;

/** How an ended request reads in its row; a passed deadline says it already.
 * @param {{state:string,dismissed?:boolean}} props - How the request stands
 * @returns {Markup} Markup for the badge, or no content.
 */
const Ended = ({ state, dismissed }) =>
  state !== 'pending' &&
  state !== 'expired' &&
  html`<${Badge} plain>${dismissed ? 'Dismissed' : stateLabels.get(state)}<//>`;

/** The row's way to answer: the button to the list, or how it ended. Who may
 * close a request without choosing anything keeps Dismiss either way.
 * @param {{approval:any, stand:ReturnType<typeof standing>, note:string, opened:boolean, onOpen:()=>void, dismiss:Markup|null}} props - What this person may do now
 * @returns {Markup} Markup for the actions.
 */
const RowActions = ({ approval, stand, note, opened, onOpen, dismiss }) => {
  if (stand.choosable) {
    return html`<${ChooseButton}
      of=${approval.ref}
      expanded=${opened}
      onOpen=${onOpen}
      hasNote=${!stand.refused && !!note.trim()}
      denied=${stand.refused}
      dismiss=${dismiss}
    />`;
  }
  return dismiss
    ? html`<div class="row approval-actions control-row" data-size="small">
        ${dismiss}
      </div>`
    : html`<${Ended}
        state=${approval.state}
        dismissed=${approval.dismissed}
      />`;
};

/** What is being decided, and how it was if it has ended.
 * @param {{approval:any, quoted:boolean, waiting:Markup|null}} props - The request, who worded it and what shows until its text is there
 * @returns {Markup} Markup for the context and outcome.
 */
const Asked = ({ approval, quoted, waiting }) => {
  const { detail, state } = approval;
  return html`${waiting ?? (quoted ? html`<${QuotedText} text=${detail.context} />` : html`<${ClampedMarkdown} body=${detail.context} />`)}
    <${Proposals} approval=${approval} options=${detail.options} />
    ${detail.detected ? html`<p class="muted small">Vespiary listed this from the end of the orchestrator’s reply. No request was filed, and nothing is held or approved by it.</p>` : null}
    <${Outcome}
      state=${state}
      dismissed=${approval.dismissed}
      detail=${detail}
    />`;
};

/** The open request's list of choices, to read only once it takes no answer.
 * @param {{body:{current:HTMLDivElement|null}, answerable:boolean, detail:DecisionDetail, quoted:boolean, choose:(option:DecisionOption)=>Promise<void>, write:(option:DecisionOption)=>void, mine:(option:DecisionOption)=>boolean, denied?:string|null, landingDenied?:string}} props - The request and what this person may do with it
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
 * @param {string|null|undefined} given - Why this person cannot decide anything
 * @returns {ReturnType<typeof offerOf> & {answerable:boolean, landingDenied?:string, choosable:boolean}}
 * Which choices are theirs, whether it still takes an answer, why this person
 * may not approve its landing and whether any choice is left to them
 */
const standing = (approval, onChoose, given) => {
  const { mine, refused } = offerOf(approval, given);
  const answerable =
    approval.state === 'pending' &&
    approval.expiresAt > Date.now() &&
    Boolean(onChoose);
  const landingDenied =
    answerable && !refused ? approval.landingDenied : undefined;
  const choosable =
    answerable &&
    approval.detail.options.some((/** @type {DecisionOption} */ { action }) =>
      mayChoose(landingDenied, action?.type)
    );
  return { mine, refused, answerable, landingDenied, choosable };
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
  const stand = standing(approval, onChoose, denied);
  const { mine, refused, answerable, landingDenied } = stand;
  const dismiss = dismissButton(approval, {
    onClick: answerable ? onDismiss : undefined,
    landingDenied,
    disabled: busy,
    denied: approval.may ? undefined : denied,
  });
  const act = { detail, quoted, choose, write, mine, landingDenied };
  const aside =
    approval.state === 'pending' &&
    html`<${Answer}
      ...${act}
      denied=${refused}
      body=${body}
      answerable=${answerable}
    />`;
  const risk = landingRisk(approval);
  return html`<${ApprovalRow}
      approval=${approval}
      risk=${risk}
      check=${check}
      title=${approval.summary}
      actions=${html`<${RowActions}
        approval=${approval}
        stand=${stand}
        note=${note}
        opened=${opened}
        onOpen=${openList}
        dismiss=${dismiss}
      />`}
      reason=${landingDenied}
      expanded=${opened}
      onToggle=${toggle}
      aside=${aside}
    >
      <${RiskLine} risk=${risk} />
      <${Asked} approval=${approval} quoted=${quoted} waiting=${waiting} /> <//
    >${dialog}`;
};
