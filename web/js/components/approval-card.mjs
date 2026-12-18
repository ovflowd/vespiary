import {
  actorOf,
  approvalEffect,
  decisionText,
  kindLabel,
  stateLabel,
  summaryVoice,
  vespiaryWorded,
} from '../lib/approvals.mjs';
import { DEADLINE_TICK_MS } from '../lib/constants.mjs';
import { dateTime } from '../lib/format.mjs';
import { useTick } from '../lib/hooks.mjs';
import { classes, html } from '../lib/html.mjs';
import { href } from '../lib/router.mjs';
import { ActionButton } from './buttons.mjs';
import { ChangeList, changeCounts, writeLines } from './change-list.mjs';
import { Deadline } from './deadline.mjs';
import { Icon } from './icons.mjs';
import { ItemCard } from './item-card.mjs';
import { Entry, KeyValues } from './key-values.mjs';
import { LogBox } from './log-box.mjs';
import { Markdown } from './markdown.mjs';
import { Notice } from './notice.mjs';
import { Badge, StateBadge, Time } from './ui.mjs';

/** @import { Markup, Tone } from '../types.d.ts' */

/** The badge tone of each state an approval ends in. */
const END_TONES = /** @type {Record<string, Tone>} */ ({
  approved: 'ok',
  denied: 'danger',
});

/** @typedef {'approve' | 'deny' | 'cancel'} Decision A pending approval's answer */

/**
 * @typedef {object} ApprovalFacts
 * @property {any} [job] - The job the approval is for, when it was loaded
 * @property {string | null} [projectName] - The project it concerns
 * @property {string | null} [nodeName] - The node it concerns
 * @property {any} [write] - The write back a `source.write` approval covers
 */

/**
 * @typedef {object} ApprovalCardProps
 * @property {any} approval - The approval as the API returns it
 * @property {ApprovalFacts} [facts] - What else is known about it
 * @property {(decision: Decision) => Promise<unknown>} [onDecide] - Decides
 * it; without it the card has no buttons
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
        >${stateLabel(state)}<//
      >`;

/**
 * Who asked, and when. The raw actor is the name's tooltip.
 *
 * @param {{ approval: any }} props - The approval
 * @returns {Markup} The line
 */
const AskedBy = ({ approval }) => {
  const who = actorOf(approval.requestedBy);

  return html`Asked by
    <strong title=${approval.requestedBy}>${who.name}</strong
    >${who.role ? ` (${who.role})` : ''} ·
    <${Time} at=${approval.createdAt} />`;
};

/**
 * What is asked: the summary, labelled with who wrote it. A write back's
 * list is shown whole from the write itself, its summary's first line above
 * it; the summary's own list stops after 20 files.
 *
 * @param {{ approval: any, write?: any }} props - The approval and its write
 * back
 * @returns {Markup} The section
 */
const Asked = ({ approval, write }) => {
  const lines = write ? writeLines(write) : null;
  const text = lines ? approval.summary.split('\n')[0] : approval.summary;

  return html`<div class="approval-asked">
    <p class="eyebrow">${summaryVoice(approval.kind)}</p>
    <${Markdown} text=${text} />
    ${
      lines
        ? html`<p class="small muted">${changeCounts(lines)}</p>
            <${ChangeList}
              lines=${lines}
              label=${`Files of ${approval.ref}`}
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
 * Where it applies and until when: project, job, node, the deadline or how
 * it was decided.
 *
 * @param {{ approval: any, facts: ApprovalFacts }} props - The approval and
 * what else is known
 * @returns {Markup} The facts
 */
const Facts = ({ approval, facts }) => {
  const { job, projectName, nodeName } = facts;
  const jobLink = approval.jobId
    ? html`<a href=${href(`/jobs/${encodeURIComponent(approval.jobId)}`)}
        >${job?.title ?? html`<code>${approval.jobId}</code>`}</a
      >`
    : null;

  return html`<${KeyValues} small=${true}>
    ${projectName ? html`<${Entry} term="Project">${projectName}<//>` : null}
    ${jobLink ? html`<${Entry} term="Job">${jobLink} ${job ? html`<${StateBadge} state=${job.state} />` : null}<//>` : null}
    ${nodeName ? html`<${Entry} term="Node">${nodeName}<//>` : null}
    ${
      approval.state === 'pending'
        ? html`<${Entry} term="Expires"
            >${dateTime(approval.expiresAt)}, then it counts as denied<//
          >`
        : html`<${Entry} term="Decision"
            >${decisionText(approval)} · <${Time} at=${approval.decidedAt}
          /><//>`
    }
  <//>`;
};

/**
 * Withdraw, then deny and approve, for a pending approval.
 *
 * @param {{ approval: any, onDecide: (decision: Decision) => Promise<unknown> }}
 * props - The approval and what decides it
 * @returns {Markup} The button row
 */
const Decisions = ({ approval, onDecide }) =>
  html`<div class="row between approval-actions">
    <${ActionButton}
      class="small ghost"
      label=${`Withdraw ${approval.ref}`}
      onClick=${() => onDecide('cancel')}
      >Withdraw<//
    >
    <div class="row">
      <${ActionButton}
        class="danger"
        label=${`Deny ${approval.ref}`}
        onClick=${() => onDecide('deny')}
        ><${Icon} name="close" />Deny<//
      >
      <${ActionButton}
        class="primary"
        label=${`Approve ${approval.ref}`}
        onClick=${() => onDecide('approve')}
        ><${Icon} name="check" />Approve<//
      >
    </div>
  </div>`;

/**
 * The approval's raw detail, for whoever wants every field.
 *
 * @param {{ approval: any }} props - The approval
 * @returns {Markup} A collapsed section, or nothing without detail
 */
const RawDetail = ({ approval }) =>
  approval.detail && Object.keys(approval.detail).length > 0
    ? html`<details>
        <summary class="small">Raw details</summary>
        <${LogBox}
          label=${`Details of ${approval.ref}`}
          text=${JSON.stringify(approval.detail, null, 2)}
        />
      </details>`
    : null;

/**
 * One approval, laid out for a decision: what is asked and by whom, what
 * approving does and how much it can break (the card's edge and the notice
 * take that tone), where it applies, and until when. A pending one has the
 * decision buttons, unless it already ran out; a decided one says who decided
 * and how.
 *
 * @param {ApprovalCardProps} props - The approval, what else is known, and
 * what decides it
 * @returns {Markup} The card
 */
export const ApprovalCard = ({ approval, facts = {}, onDecide }) => {
  useTick(DEADLINE_TICK_MS);
  const pending = approval.state === 'pending';
  const open = pending && approval.expiresAt > Date.now();
  const effect = approvalEffect(approval, facts);

  return html`<${ItemCard}
    class=${classes('approval', open && `risk-${effect.tone}`)}
    title=${html`<${ApprovalKind} kind=${approval.kind} />${' '}<code
        class="ref"
        >${approval.ref}</code
      >`}
    subtitle=${html`<${AskedBy} approval=${approval} />`}
    aside=${pending ? html`<${Deadline} at=${approval.expiresAt} />` : html`<${ApprovalState} state=${approval.state} />`}
  >
    <div class="approval-body">
      <${Asked} approval=${approval} write=${facts.write} />
      <div class="stack">
        ${
          open
            ? html`<${Notice} tone=${effect.tone} title="If you approve">
                <p>${effect.text}</p>
              <//>`
            : null
        }
        <${Facts} approval=${approval} facts=${facts} />
      </div>
    </div>
    <${RawDetail} approval=${approval} />
    ${open && onDecide ? html`<${Decisions} approval=${approval} onDecide=${onDecide} />` : null}
    ${pending && !open ? html`<p class="muted small">It ran out and counts as denied: Vespiary marks it expired shortly.</p>` : null}
  <//>`;
};
