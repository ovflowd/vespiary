import {
  approvalEffect,
  excerpt,
  kindLabel,
  REVIEW_CHOICES,
  stateLabel,
  summaryVoice,
  vespiaryWorded,
} from '../lib/approvals.mjs';
import { DEADLINE_TICK_MS } from '../lib/constants.mjs';
import { dateTime, sentenceCase } from '../lib/format.mjs';
import { classes, html } from '../lib/html.mjs';
import { changeOf, commitsOf, isQuoted } from '../lib/landing-change.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { useApprovalDetail, useOpened } from '../lib/use-approval-detail.mjs';
import { useTick } from '../lib/use-poll.mjs';
import { usePrefixedId } from '../lib/use-prefixed-id.mjs';
import { Lock, reasonFor, refusals } from './approval-refusals.mjs';
import { Evidence, ReviewDetails } from './approval-review.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { WriteChanges } from './changes-dialog.mjs';
import { DetailsButton } from './details-button.mjs';
import { Ago, CopyTime } from './exact-time.mjs';
import { Icon } from './icons.mjs';
import { Entry, KeyValues } from './key-values.mjs';
import { LandingChange, QuotedText } from './landing-change.mjs';
import { ClampedMarkdown } from './markdown.mjs';
import { Notice } from './notice.mjs';
import { ProjectLink } from './project-link.mjs';
import { JobTitle, TruncatedText } from './truncated-text.mjs';
import { Badge } from './ui/badge.mjs';
import { StateBadge } from './ui/state-badge.mjs';
import { UserLink } from './user-link.mjs';

/** @import { OpenOne } from '../lib/use-approval-detail.mjs' */
/** @import { Project } from './project-link.mjs' */
/** @import { Markup, Tone } from '../types.d.ts' */

/** The badge tone of each state an approval ends in. */
const END_TONES = /** @type {Record<string, Tone>} */ ({
  approved: 'ok',
  denied: 'danger',
});

/** @typedef {'three'|'sweep'|'land'|'approve' | 'deny' | 'dismiss'} Decision A pending approval's answer, or closing it without one */

/**
 * @typedef {object} ApprovalFacts
 * @property {any} [job] - The job the approval is for, when it was loaded
 * @property {Project} [project] - The visible project
 * @property {string | null} [projectName] - The project it concerns
 * @property {string | null} [nodeName] - The node it concerns
 * @property {any} [write] - The write back a `source.write` approval covers
 */

/**
 * @typedef {object} ApprovalCardProps
 * @property {any} approval - The approval as the API returns it
 * @property {Markup} [check] - Pending list selection
 * @property {ApprovalFacts} [facts] - What else is known about it
 * @property {(decision: Decision) => Promise<unknown>} [onDecide] - Decides
 * it; without it the card has no buttons
 * @property {string | null} [denied] - Why the signed-in person may not
 * answer or dismiss it, which those buttons then say
 * @property {OpenOne} [list] - The list it stands in, which opens one at a time
 * @property {boolean} [startOpen] - Whether it is open at first, as on its own
 * page
 */

/**
 * An approval's kind: Vespiary's own in words, any other as code, exactly as
 * the requester named it, so a requester's kind never reads as one of
 * Vespiary's.
 *
 * @param {{ kind: string }} props - The kind
 * @returns {Markup} The name
 */
export const ApprovalKind = ({ kind }) =>
  vespiaryWorded(kind) ? kindLabel(kind) : html`<code>${kind}</code>`;

/**
 * An approval's state as a badge, `cancelled` read as withdrawn or dismissed.
 *
 * @param {{ state: string, dismissed?: boolean }} props - The state
 * @returns {Markup} The badge
 */
export const ApprovalState = ({ state, dismissed }) =>
  state === 'pending'
    ? html`<${StateBadge} state=${state} />`
    : html`<${Badge} tone=${END_TONES[state] ?? 'neutral'}
        >${sentenceCase(stateLabel(state, dismissed))}<//
      >`;

/**
 * What is asked: the summary, labelled with who wrote it. A write back shows
 * its summary's first line, its counts and a button that opens every file
 * and its diff; the summary's own list stops after 20 files.
 *
 * @param {{ approval: any, write?: any }} props - The approval and its write
 * back
 * @returns {Markup} The section
 */
const Asked = ({ approval, write }) => {
  const text = write ? approval.summary.split('\n')[0] : approval.summary;

  return html`<div class="approval-asked">
    ${
      isQuoted(approval)
        ? html`<${QuotedText} text=${text} />`
        : html`<p class="eyebrow">${summaryVoice(approval.kind)}</p>
            <${ClampedMarkdown} body=${text} openRouteLinksInNewTab />`
    }
    ${
      write
        ? html`<${WriteChanges}
            write=${write}
            title=${`Changes of ${approval.ref}`}
          />`
        : null
    }
    ${
      approval.kind === 'source.write'
        ? html`<p>
            <a class="setting-link" href=${href('/projects?view=writes')}
              >Write-backs on the Projects page</a
            >
          </p>`
        : null
    }
  </div>`;
};

/** @param {{at:number}} props - A moment
 * @returns {Markup} The exact time, with its ISO form to copy */
const Exact = ({ at }) =>
  html`<span class="time-line">${dateTime(at)} <${CopyTime} at=${at} /></span>`;

/**
 * Where the approval applies and its exact times.
 *
 * @param {{ approval: any, facts: ApprovalFacts }} props - The approval and
 * what else is known
 * @returns {Markup} The facts
 */
const Facts = ({ approval, facts }) => {
  const { job, projectName, nodeName } = facts;
  const jobLink = approval.jobId
    ? html`<${JobTitle}
        job=${job ?? { id: approval.jobId }}
        href=${href(jobPath(approval.jobId))}
      />`
    : null;

  return html`<${KeyValues} small=${true}>
    ${projectName ? html`<${Entry} term="Project"><${ProjectLink} project=${facts.project} fallback=${projectName} /><//>` : null}
    ${jobLink ? html`<${Entry} term="Job"><span class="job-line">${jobLink} ${job ? html`<${StateBadge} state=${job.state} startedAt=${job.startedAt} />` : null}</span><//>` : null}
    ${nodeName ? html`<${Entry} term="Node">${nodeName}<//>` : null}
    <${Entry} term="Asked"><${Exact} at=${approval.createdAt} /><//>
    ${
      approval.decidedAt
        ? html`<${Entry} term="Decided"
            ><${Exact} at=${approval.decidedAt}
          /><//>`
        : html`<${Entry} term="Expires">${dateTime(approval.expiresAt)}<//>`
    }
  <//>`;
};

/**
 * @param {{approval:any}} props - The deadline and its effect
 * @returns {Markup} Markup for the expiry.
 */
const Expiry = ({ approval }) => {
  const left = approval.expiresAt - Date.now();
  const expired = left <= 0 || approval.state === 'expired';
  const tone = left < 7200000 ? 'warn' : 'neutral';
  const remaining =
    left < 3600000
      ? `${Math.ceil(left / 60000)} min`
      : `${Math.round(left / 3600000)} h`;
  return html`<${Badge} tone=${expired ? 'danger' : tone}
    >${expired ? 'Expired' : `Expires in ${remaining}`}<//
  >`;
};

/** The answer to a review loop, or how any other approval ended.
 * @param {{approval:any}} props - Decision record
 * @returns {Markup} Markup for the result.
 */
const Result = ({ approval: a }) => {
  const { choice } = a.detail ?? {};
  const label =
    choice === 'land'
      ? 'Findings accepted'
      : (REVIEW_CHOICES.get(choice) ?? (choice && sentenceCase(choice)));
  return a.kind === 'approval' && label
    ? html`<${Badge}>${label}<//>`
    : html`<${ApprovalState} state=${a.state} dismissed=${a.dismissed} />`;
};

/**
 * @param {{approval:any}} props - Decision record
 * @returns {Markup} Markup for the user link.
 */
const Outcome = ({ approval: a }) =>
  html`<div class="approval-meta muted small">
    <span>
      <${UserLink}
        personId=${a.deciderPersonId}
        actor=${a.decidedBy}
        via=${a.decidedVia}
      />
      ${a.decidedAt && html`<${Ago} at=${a.decidedAt} />`}
    </span>
    <${Result} approval=${a} />
  </div>`;

/** The colours of the answers of the request that is open. In a list every
 * answer is a plain button.
 * @type {Partial<Record<Decision, string>>} */
const ANSWER_LOOKS = {
  approve: 'primary',
  deny: 'danger',
  land: 'danger',
};

/**
 * @param {ApprovalCardProps & {effect:string,main:boolean}} props - Available decisions, and whether the request is open
 * @returns {Markup} Markup for the row.
 */
const Decisions = ({ approval: a, main, denied, onDecide, effect }) => {
  const review = a.kind === 'approval';
  const choices = a.detail?.choices ?? ['another', 'land'];
  const disabled = a.kind === 'land';
  const refused = refusals(a, denied);
  /** @param {Decision} decision - Command
   * @param {string} label - Button label
   * @param {string} help - Effect
   * @param {string} [icon] - Compact review action
   * @returns {Markup} Markup for the action button.
   */
  const action = (decision, label, help, icon) => {
    const reason = reasonFor(decision, refused);
    return html`<${ActionButton}
      class=${classes('small', icon && 'icon', decision === 'dismiss' && 'ghost', main && ANSWER_LOOKS[decision])}
      denied=${icon && reason ? `${label} · ${reason}` : reason}
      label=${review ? label : `${label} ${a.ref}`}
      opensDialog
      title=${icon ? `${label} · ${help}` : help}
      onClick=${() => onDecide?.(decision)}
      >${icon ? html`<${Icon} name=${icon} />` : label}<//
    >`;
  };
  const dismiss =
    (a.may ? a.may.dismiss : true) &&
    action(
      'dismiss',
      'Dismiss',
      'Close it without answering. Nothing is approved',
      // A review's row is full: a fifth labelled button takes a line of its own.
      review ? 'close' : undefined
    );
  const lock = html`<${Lock} ...${refused} />`;
  if (review) {
    return html`<div class="row approval-actions control-row" data-size="small">
      ${lock}
      ${choices.includes('another') && action('approve', 'Another round', 'Queue one more review round for this commit')}
      ${choices.includes('three') && action('three', 'Three more rounds', 'Allow three additional rounds', 'rerun')}
      ${choices.includes('sweep') && action('sweep', 'Class sweep', 'Authorize a class sweep', 'layers')}
      ${action('deny', 'Cancel loop', 'Stop the review loop without landing', 'circleStop')}
      ${choices.includes('land') && action('land', 'Accept findings', 'Confirm with a passkey to file follow-ups and queue this commit for checks.')}
      ${dismiss}
    </div>`;
  }
  return html`<div class="row approval-actions control-row" data-size="small">
    ${lock}
    ${disabled ? html`<span>Land is disabled</span>` : action('approve', 'Approve', effect)}
    ${action('deny', 'Deny', 'Reject this request and notify the requester')}
    ${dismiss}
  </div>`;
};

/**
 * @param {{approval:any}} props - Any request. Only one that lands work has a change to look at
 * @returns {Markup} Markup for the landing change.
 */
const Landing = ({ approval: a }) =>
  html`<${LandingChange}
    change=${changeOf(a)}
    commits=${commitsOf(a)}
    decided=${a.state !== 'pending'}
  />`;

/** Who asked, for what kind of action when the title does not say it, and when.
 * @param {{id:string,approval:any,titled:boolean}} props - Request and where its requester shows
 * @returns {Markup} Markup for the approval meta.
 */
const Meta = ({ id, approval: a, titled }) =>
  html`<div class="approval-meta muted small">
    <span id=${id}>
      ${
        titled &&
        html`<${Badge} plain
          ><span class="truncate"><${ApprovalKind} kind=${a.kind} /></span
        ><//>`
      }
      ${a.requestedBy && html`<${UserLink} personId=${a.requesterPersonId} actor=${a.requestedBy} displayOnly=${a.kind === 'request'} />`}
    </span>
    <span>
      <${Ago} at=${a.createdAt} />
      ${['pending', 'expired'].includes(a.state) && html`<${Expiry} approval=${a} />`}
    </span>
  </div>`;

/** The start of a request whose kind is all its requester called it, so
 * the row says what one approves. The words stand in a block of their own
 * under their label, which no text of theirs can close or leave.
 * @param {{approval:any}} props - Request without a title
 * @returns {Markup} Markup for the approval quote.
 */
const Quote = ({ approval: a }) =>
  !vespiaryWorded(a.kind) &&
  a.summary &&
  html`<div class="approval-quote small">
    <span class="muted">${summaryVoice(a.kind)}</span>
    <blockquote>${excerpt(a.summary)}</blockquote>
  </div>`;

/** What an open row shows below its header: the details, and beside them
 * whatever answers the request. They stack where the card is narrow.
 * @param {{id:string, expanded:boolean, aside:Markup|null|undefined|false, children:Markup}} props - The panel's id, whether it shows, the answer controls and the details
 * @returns {Markup} Markup for the panel.
 */
const RowBody = ({ id, expanded, aside, children }) => {
  if (!aside) {
    return html`<div id=${id} hidden=${!expanded} class="disclosure-body">
      <div class="stack">${children}</div>
    </div>`;
  }
  return html`<div id=${id} hidden=${!expanded} class="approval-split">
    <div class="disclosure-body"><div class="stack">${children}</div></div>
    <div class="approval-answer">${aside}</div>
  </div>`;
};

/**
 * @param {{approval:any,check?:Markup,title?:string,actions:Markup,reason?:string,children:Markup,aside?:Markup|null|false,tone?:string,expanded:boolean,onToggle:()=>void}} props - Request, evidence, what answers it beside the evidence, why an action is missing, whether it is open and what turns that
 * @returns {Markup} Markup for the truncated text.
 */
export function ApprovalRow({
  approval: a,
  check,
  title,
  actions,
  reason,
  children,
  aside,
  tone,
  expanded,
  onToggle,
}) {
  const id = usePrefixedId('approval');
  return html`<article
    class=${classes('card', 'approval', tone && `risk-${tone}`)}
    data-row=${a.id}
    aria-labelledby=${`${id} ${id}-by`}
  >
    <div class="approval-header control-row" data-size="small">
      <div class="approval-heading">
        ${check && html`<label class="approval-select">${check}</label>`}
        <div class="approval-info">
          <h3 id=${id}>
            <${TruncatedText} text=${title || kindLabel(a.kind)}
              ><span
                >${title || html`<${ApprovalKind} kind=${a.kind} />`}</span
              ><//
            >
            <code class="ref">${a.ref}</code>
          </h3>
          ${!title && !expanded && html`<${Quote} approval=${a} />`}
          <${Meta} id=${`${id}-by`} approval=${a} titled=${Boolean(title)} />
        </div>
      </div>
      ${actions}
      <${DetailsButton}
        class="approval-details"
        of=${a.ref}
        expanded=${expanded}
        controls=${`${id}-details`}
        onClick=${onToggle}
      />
      ${reason && html`<p class="approval-reason small muted">${reason}</p>`}
    </div>
    ${a.state === 'pending' && html`<${Landing} approval=${a} />`}
    <${RowBody} id=${`${id}-details`} expanded=${expanded} aside=${aside}>
      ${a.state !== 'pending' && html`<${Landing} approval=${a} />`} ${children}
    <//>
  </article>`;
}

/**
 * @param {ApprovalCardProps & {open:boolean,main:boolean,effect:string}} props - Current decision or available actions
 * @returns {Markup} Markup for the outcome.
 */
function Actions(props) {
  const { approval: a, open, main, onDecide, denied, effect } = props;
  if (!open || !onDecide) {
    return (
      !['pending', 'expired'].includes(a.state) &&
      html`<${Outcome} approval=${a} />`
    );
  }
  return html`<${Decisions}
    approval=${a}
    main=${main}
    effect=${effect}
    onDecide=${onDecide}
    denied=${denied}
  />`;
}

/**
 * @param {any} approval - Decision and its available actions
 * @returns {boolean} Whether a positive choice is available
 */
function hasApprovalAction(approval) {
  const choices = approval.detail?.choices;
  return (
    !approval.approveDenied &&
    approval.kind !== 'land' &&
    (approval.kind !== 'approval' || !choices || choices.length > 1)
  );
}

/** What saying no does, for the answers the viewer has.
 * @param {{may?:{deny:boolean,dismiss:boolean}}} props - What the server lets them do, all without its word
 * @returns {Markup} Markup for the explanation, if there is anything to say.
 */
const AnswerHelp = ({
  may: { deny, dismiss } = { deny: true, dismiss: true },
}) =>
  (deny || dismiss) &&
  html`<p class="muted small">
    ${deny && 'Deny answers no and tells whoever asked. '}
    ${dismiss && 'Dismiss closes it without an answer, and whatever waits on it takes that as no.'}
  </p>`;

/**
 * @param {ApprovalCardProps} props - Request, facts and commands
 * @returns {Markup} Markup for “If you approve”.
 */
export const ApprovalCard = ({
  approval: listed,
  check,
  facts = {},
  onDecide,
  denied,
  list,
  startOpen,
}) => {
  useTick(DEADLINE_TICK_MS);
  const [opened, toggle] = useOpened(listed.id, { list, startOpen });
  const { approval: a, waiting } = useApprovalDetail(listed, opened);
  const pending = a.state === 'pending';
  const open = pending && a.expiresAt > Date.now();
  const review = a.kind === 'approval';
  const effect = approvalEffect(a, facts);
  const title = a.title || facts.job?.title;
  return html`<${ApprovalRow}
    approval=${a}
    check=${check}
    title=${title}
    tone=${open ? effect.tone : undefined}
    expanded=${opened}
    onToggle=${toggle}
    reason=${a.approveDenied}
    actions=${html`<${Actions} approval=${a} main=${opened} effect=${effect.text} open=${open} onDecide=${onDecide} denied=${denied} />`}
  >
    <${Asked} approval=${a} write=${facts.write} />
    ${open && hasApprovalAction(a) && effect.text !== a.summary && html`<${Notice} tone=${effect.tone} title="If you approve"><p>${effect.text}</p><//>`}
    ${open && !review && html`<${AnswerHelp} may=${a.may} />`}
    ${a.detail?.withdrawn && html`<p class="small">${a.detail.withdrawn}</p>`}
    <${Facts} approval=${a} facts=${facts} />
    ${
      waiting ??
      html`${review && html`<${ReviewDetails} detail=${a.detail} />`}
        <${Evidence} approval=${a} />`
    }
  <//>`;
};
