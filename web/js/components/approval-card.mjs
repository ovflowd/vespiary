import { useState } from 'preact/hooks';

import {
  actorOf,
  approvalEffect,
  decidedWhere,
  kindLabel,
  REVIEW_CHOICES,
  stateLabel,
  summaryVoice,
  vespiaryWorded,
} from '../lib/approvals.mjs';
import { DEADLINE_TICK_MS } from '../lib/constants.mjs';
import { dateTime, sentenceCase } from '../lib/format.mjs';
import { useTick } from '../lib/hooks.mjs';
import { classes, html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { useApprovalDetail } from './approval-detail.mjs';
import { ReviewDetails } from './approval-review.mjs';
import { ActionButton, CopyButton } from './buttons.mjs';
import { WriteChanges } from './changes-dialog.mjs';
import { DetailsButton } from './details-button.mjs';
import { Modal } from './dialog.mjs';
import { Icon } from './icons.mjs';
import { Entry, KeyValues } from './key-values.mjs';
import { LogBox } from './log-box.mjs';
import { ClampedMarkdown } from './markdown.mjs';
import { Notice } from './notice.mjs';
import { ProjectLink } from './project-link.mjs';
import { JobTitle, TruncatedText } from './truncated-text.mjs';
import { Badge, StateBadge, Time, usePrefixedId } from './ui.mjs';
import { UserLink } from './user-link.mjs';

/** @import { Markup, Tone } from '../types.d.ts' */

/** The badge tone of each state an approval ends in. */
const END_TONES = /** @type {Record<string, Tone>} */ ({
  approved: 'ok',
  denied: 'danger',
});

/** @typedef {'three'|'sweep'|'land'|'approve' | 'deny' | 'cancel'} Decision A pending approval's answer */

/**
 * @typedef {object} ApprovalFacts
 * @property {any} [job] - The job the approval is for, when it was loaded
 * @property {import('./project-link.mjs').Project} [project] - The visible project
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
 * approve or deny it, which those buttons then say
 * @property {boolean} [withdraw] - Whether they may withdraw it, an owner's
 * step; true when left out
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
 * An approval's state as a badge, `cancelled` read as withdrawn.
 *
 * @param {{ state: string }} props - The state
 * @returns {Markup} The badge
 */
export const ApprovalState = ({ state }) =>
  state === 'pending'
    ? html`<${StateBadge} state=${state} />`
    : html`<${Badge} tone=${END_TONES[state] ?? 'neutral'}
        >${sentenceCase(stateLabel(state))}<//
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
    <p class="eyebrow">${summaryVoice(approval.kind)}</p>
    <${ClampedMarkdown} body=${text} openRouteLinksInNewTab />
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

/**
 * Where the approval applies and its exact deadline.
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
    ${jobLink ? html`<${Entry} term="Job"><span class="job-line">${jobLink} ${job ? html`<${StateBadge} state=${job.state} />` : null}</span><//>` : null}
    ${nodeName ? html`<${Entry} term="Node">${nodeName}<//>` : null}
    <${Entry} term="Expires">${dateTime(approval.expiresAt)}<//>
  <//>`;
};

/** @param {{approval:any}} props - The deadline and its effect */
const Expiry = ({ approval }) => {
  const left = approval.expiresAt - Date.now();
  const expired = left <= 0 || approval.state === 'expired';
  const tone = left < 7200000 ? 'warn' : 'neutral';
  const remaining =
    left < 3600000
      ? `${Math.ceil(left / 60000)} min`
      : `${Math.round(left / 3600000)} h`;
  return html`<${Badge}
    tone=${expired ? 'danger' : tone}
    title=${dateTime(approval.expiresAt)}
    >${expired ? 'Expired' : `Expires in ${remaining}`}<//
  >`;
};

/** @param {{approval:any}} props - Decision record */
const Outcome = ({ approval: a }) => {
  const who = actorOf(a.decidedBy);
  const via = who.role === 'passkey' ? 'passkey' : decidedWhere(a);
  return html`<div class="approval-line muted small">
    <span class="approval-cut"
      ><${UserLink}
        personId=${a.deciderPersonId}
        actor=${a.decidedBy}
        at=${a.decidedAt}
        via=${a.decidedVia}
    /></span>
    ${via && html`<span class="approval-cut">${via === 'passkey' && html`<${Icon} name="key" />`} via ${via}</span>`}
    <${Time} at=${a.decidedAt} />
    ${a.kind === 'approval' && a.detail?.choice ? html`<${Badge}>${a.detail.choice === 'land' ? 'Findings accepted' : (REVIEW_CHOICES.get(a.detail.choice) ?? a.detail.choice)}<//>` : html`<${ApprovalState} state=${a.state} />`}
  </div>`;
};

/** @param {ApprovalCardProps & {effect:string}} props - Available decisions */
const Decisions = ({
  approval: a,
  denied,
  withdraw = true,
  onDecide,
  effect,
}) => {
  const review = a.kind === 'approval';
  const choices = a.detail?.choices ?? ['another', 'land'];
  const disabled = a.kind === 'land';
  /** @param {Decision} decision - Command
   * @param {string} label - Button label
   * @param {string} help - Effect
   * @param {string} [icon] - Compact review action */
  const action = (decision, label, help, icon) => {
    const reason = decision === 'cancel' ? undefined : denied;
    return html`<${ActionButton}
      class=${classes('small', icon && 'icon', { three: '', sweep: '', approve: 'primary', deny: 'danger', land: 'danger', cancel: 'ghost' }[decision])}
      denied=${icon && reason ? `${label} · ${reason}` : reason}
      label=${review ? label : `${label} ${a.ref}`}
      opensDialog
      title=${icon ? `${label} · ${help}` : help}
      onClick=${() => onDecide?.(decision)}
      >${icon ? html`<${Icon} name=${icon} />` : label}<//
    >`;
  };
  const lock =
    denied &&
    html`<${Badge} icon="lock" title=${denied}
      >${denied === 'Only an owner can decide' ? denied : 'Permission required'}<//
    >`;
  if (review) {
    return html`<div class="row approval-actions control-row" data-size="small">
      ${lock}
      ${choices.includes('another') && action('approve', 'Another round', 'Queue one more review round for this commit')}
      ${choices.includes('three') && action('three', 'Three more rounds', 'Allow three additional rounds', 'rerun')}
      ${choices.includes('sweep') && action('sweep', 'Class sweep', 'Authorize a class sweep', 'layers')}
      ${action('deny', 'Cancel loop', 'Stop the review loop without landing', 'circleStop')}
      ${choices.includes('land') && action('land', 'Accept findings and file follow-ups', 'Accept outstanding findings and record minor follow-ups for this commit. The merge queue still needs a fresh approved review.')}
    </div>`;
  }
  return html`<div class="row approval-actions control-row" data-size="small">
    ${lock}
    ${disabled ? html`<span>Land is disabled</span>` : action('approve', 'Approve', effect)}
    ${action('deny', 'Deny', 'Reject this request and notify the requester')}
    ${!disabled && withdraw && action('cancel', 'Withdraw', 'Cancel the request and notify the requester')}
  </div>`;
};

/** @param {{approval:any}} props - Raw evidence */
const RawDetail = ({ approval }) => {
  const [open, setOpen] = useState(false);
  const text = open ? JSON.stringify(approval.detail, null, 2) : '';
  return html`<button
      type="button"
      class="small ghost"
      onClick=${() => setOpen(true)}
    >
      Raw details
    </button>
    ${open && html`<${Modal} open title=${`Raw details · ${approval.ref}`} onClose=${() => setOpen(false)} actions=${html`<${CopyButton} text=${text} label="Copy JSON" />`}><${LogBox} label="Approval JSON" text=${text} /><//>`}`;
};

/** @param {{approval:any,check?:Markup,title:string,actions:Markup,children:Markup,tone?:string,onOpen?:()=>void}} props - Request, evidence and what to do once it is opened */
export function ApprovalRow({
  approval: a,
  check,
  title,
  actions,
  children,
  tone,
  onOpen,
}) {
  const id = usePrefixedId('approval');
  const [expanded, setExpanded] = useState(false);
  const pending = a.state === 'pending';
  return html`<article
    class=${classes('card', 'approval', tone && `risk-${tone}`)}
    data-row=${a.id}
    aria-labelledby=${id}
  >
    <div class="approval-header control-row" data-size="small">
      <div class="approval-heading">
        ${check && html`<label class="approval-select">${check}</label>`}
        <div class="approval-info">
          <div class="approval-line">
            <h3 id=${id}>
              <${TruncatedText} text=${title}><span>${title}</span><//>
            </h3>
            <code class="ref">${a.ref}</code>
          </div>
          <div class="approval-line muted small">
            <${Badge}
              ><span class="approval-cut"
                >${title === kindLabel(a.kind) ? a.kind : html`<${ApprovalKind} kind=${a.kind} />`}</span
              ><//
            >
            ${a.requestedBy && html`<${UserLink} personId=${a.requesterPersonId} actor=${a.requestedBy} displayOnly=${a.kind === 'request'} at=${a.createdAt} />`}
            <${Time} at=${a.createdAt} />
            ${(pending || a.state === 'expired') && html`<${Expiry} approval=${a} />`}
          </div>
        </div>
      </div>
      ${actions}
      <${DetailsButton}
        class="approval-details"
        expanded=${expanded}
        controls=${`${id}-details`}
        onClick=${() => {
          setExpanded(!expanded);
          onOpen?.();
        }}
      />
    </div>
    <div id=${`${id}-details`} hidden=${!expanded} class="disclosure-body">
      <div class="stack">${children}</div>
    </div>
  </article>`;
}

/** @param {ApprovalCardProps & {open:boolean,effect:string}} props - Current decision or available actions */
function Actions({ approval: a, open, onDecide, withdraw, denied, effect }) {
  if (!open || !onDecide) {
    return (
      !['pending', 'expired'].includes(a.state) &&
      html`<${Outcome} approval=${a} />`
    );
  }
  const ownerOnly =
    ['approval', 'review-cap', 'mcp-server', 'unsigned-skill'].includes(
      a.kind
    ) && !isAdmin();
  return html`<${Decisions}
    approval=${a}
    effect=${effect}
    onDecide=${onDecide}
    denied=${ownerOnly ? 'Only an owner can decide' : denied}
    withdraw=${withdraw}
  />`;
}

/** @param {{approval:any}} props - Command or tool inputs, and underlying request data */
function Evidence({ approval: a }) {
  return html`
    ${
      typeof a.detail?.command === 'string' &&
      html`<strong>Command</strong>
        <${LogBox} label="Command" text=${a.detail.command} />`
    }
    ${
      a.kind === 'mcp-server' &&
      a.detail?.tool &&
      html`${
          a.detail.description !== a.summary &&
          html`<strong>Untrusted tool description</strong>
            <p>${a.detail.description}</p>`
        }
        <strong>Arguments</strong>
        <pre>${JSON.stringify(a.detail.arguments, null, 2)}</pre>`
    }
    ${isAdmin() && a.detail && Object.keys(a.detail).length > 0 && html`<${RawDetail} approval=${a} />`}
  `;
}

/** @param {any} approval - Request without a loaded job title */
function fallbackTitle(approval) {
  return (
    approval.jobId ||
    (vespiaryWorded(approval.kind)
      ? kindLabel(approval.kind)
      : 'Approval request')
  );
}

/**
 * @param {any} approval - Decision and its available actions
 * @returns {boolean} Whether a positive choice is available
 */
function hasApprovalAction(approval) {
  const choices = approval.detail?.choices;
  return (
    approval.kind !== 'land' &&
    (approval.kind !== 'approval' || !choices || choices.length > 1)
  );
}

/** @param {ApprovalCardProps} props - Request, facts and commands */
export const ApprovalCard = ({
  approval: listed,
  check,
  facts = {},
  onDecide,
  denied,
  withdraw,
}) => {
  useTick(DEADLINE_TICK_MS);
  const [opened, setOpened] = useState(false);
  const { approval: a, waiting } = useApprovalDetail(listed, opened);
  const pending = a.state === 'pending';
  const open = pending && a.expiresAt > Date.now();
  const review = a.kind === 'approval';
  const effect = approvalEffect(a, facts);
  const title = a.title || facts.job?.title || fallbackTitle(a);
  return html`<${ApprovalRow}
    approval=${a}
    check=${check}
    title=${title}
    tone=${open ? effect.tone : undefined}
    onOpen=${() => setOpened(true)}
    actions=${html`<${Actions} approval=${a} effect=${effect.text} open=${open} onDecide=${onDecide} denied=${denied} withdraw=${withdraw} />`}
  >
    <${Asked} approval=${a} write=${facts.write} />
    ${open && hasApprovalAction(a) && effect.text !== a.summary && html`<${Notice} tone=${effect.tone} title="If you approve"><p>${effect.text}</p><//>`}
    <${Facts} approval=${a} facts=${facts} />
    ${
      waiting ??
      html`${review && html`<${ReviewDetails} detail=${a.detail} />`}
        <${Evidence} approval=${a} />`
    }
  <//>`;
};
