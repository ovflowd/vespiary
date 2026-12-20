import {
  approvalEffect,
  DECISIONS,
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
import { href, jobPath } from '../lib/router.mjs';
import { ActionButton } from './buttons.mjs';
import { WriteChanges } from './changes-dialog.mjs';
import { Deadline } from './deadline.mjs';
import { Disclosure } from './disclosure.mjs';
import { Icon } from './icons.mjs';
import { ItemCard } from './item-card.mjs';
import { Entry, KeyValues } from './key-values.mjs';
import { LogBox } from './log-box.mjs';
import { Markdown } from './markdown.mjs';
import { Notice } from './notice.mjs';
import { ProjectLink } from './project-link.mjs';
import { JobTitle } from './truncated-text.mjs';
import { Badge, StateBadge, Time } from './ui.mjs';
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
        >${stateLabel(state)}<//
      >`;

/**
 * Who asked, and when.
 *
 * @param {{ approval: any }} props - The approval
 * @returns {Markup} The line
 */
const AskedBy = ({ approval }) => {
  return html`Asked by
    <${UserLink}
      personId=${approval.requesterPersonId}
      actor=${approval.requestedBy}
      displayOnly=${approval.kind === 'request'}
      at=${approval.createdAt}
    />
    · <${Time} at=${approval.createdAt} />`;
};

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
    <${Markdown} softBreaks source=${text} openRouteLinksInNewTab />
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
 * Where it applies and until when: project, job, node, the deadline or how
 * it was decided.
 *
 * @param {{ approval: any, facts: ApprovalFacts }} props - The approval and
 * what else is known
 * @returns {Markup} The facts
 */
const Facts = ({ approval, facts }) => {
  const { job, projectName, nodeName } = facts;
  const verb = DECISIONS[approval.state];

  const decision = verb
    ? html`${verb} by
        <${UserLink}
          personId=${approval.deciderPersonId}
          actor=${approval.decidedBy}
          at=${approval.decidedAt}
          via=${approval.decidedVia}
        />`
    : decisionText(approval);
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
    ${
      approval.state === 'pending'
        ? html`<${Entry} term="Expires"
            >${dateTime(approval.expiresAt)}, then it counts as denied<//
          >`
        : html`<${Entry} term="Decision"
            >${decision} · <${Time} at=${approval.decidedAt}
          /><//>`
    }
  <//>`;
};

/** @param {Parameters<typeof Decisions>[0]} props - Owner choices */
const ReviewDecisions = ({ approval, onDecide, denied }) =>
  html`<div class="row approval-actions">
    <${ActionButton} denied=${denied} onClick=${() => onDecide('deny')}
      >Cancel loop<//
    >
    ${
      (approval.detail.choices?.includes('another') ?? true) &&
      html`<${ActionButton}
        denied=${denied}
        onClick=${() => onDecide('approve')}
        >Another round<//
      >`
    }
    ${
      approval.detail.choices?.includes('three') &&
      html`<${ActionButton} denied=${denied} onClick=${() => onDecide('three')}
        >Three more rounds<//
      >`
    }
    ${
      approval.detail.choices?.includes('sweep') &&
      html`<${ActionButton} denied=${denied} onClick=${() => onDecide('sweep')}
        >Class sweep<//
      >`
    }
    ${
      (approval.detail.choices?.includes('land') ?? true) &&
      html`<${ActionButton}
        class="danger"
        denied=${denied}
        onClick=${() => onDecide('land')}
        >Land as is with follow-ups<//
      >`
    }
  </div>`;
/**
 * Withdraw, then deny and approve, for a pending approval: withdrawing only
 * when the person may, and the other two saying why when they may not.
 *
 * @param
 * {{ approval: any, onDecide: (decision: Decision) => Promise<unknown>, denied?: string | null, withdraw?: boolean }}
 * props - The approval, what decides it, why the person may not decide it,
 * and whether they may withdraw it
 * @returns {Markup} The button row
 */
const Decisions = ({ approval, onDecide, denied, withdraw = true }) =>
  approval.kind === 'approval'
    ? ReviewDecisions({ approval, onDecide, denied })
    : html`<div class="row between approval-actions">
        ${
          withdraw && approval.kind !== 'land'
            ? html`<${ActionButton}
                class="small ghost"
                label=${`Withdraw ${approval.ref}`}
                onClick=${() => onDecide('cancel')}
                >Withdraw<//
              >`
            : html`<span></span>`
        }
        <div class="row">
          <${ActionButton}
            class="danger"
            label=${`Deny ${approval.ref}`}
            onClick=${() => onDecide('deny')}
            denied=${denied}
            ><${Icon} name="close" />Deny<//
          >
          ${
            approval.kind === 'land'
              ? null
              : html`
                  <${ActionButton}
                    class="primary"
                    label=${`Approve ${approval.ref}`}
                    onClick=${() => onDecide('approve')}
                    denied=${denied}
                    ><${Icon} name="check" />Approve<//
                  >
                `
          }
        </div>
      </div>`;

/** @param {{approval:any}} props - Evidence for the owner */
const ReviewDetails = ({ approval: { kind, detail } }) =>
  kind !== 'approval'
    ? null
    : html`
        <div class="stack">
          <strong>Review rounds</strong>
          <pre>${detail.history}</pre>
          ${
            detail.rootCauses?.length > 0 &&
            html`<details open>
              <summary>Consolidated root causes</summary>
              <pre>${detail.rootCauses.join('\n')}</pre>
            </details>`
          }
          ${
            detail.report &&
            html`<details>
              <summary>Latest report</summary>
              <pre>${detail.report}</pre>
            </details>`
          }
          ${
            detail.minors?.length > 0 &&
            html`<details>
              <summary>MINOR follow-ups</summary>
              <pre>${detail.minors.join('\n\n')}</pre>
            </details>`
          }
        </div>
      `;

/**
 * The approval's raw detail, for whoever wants every field.
 *
 * @param {{ approval: any }} props - The approval
 * @returns {Markup} A collapsed section, or nothing without detail
 */
const RawDetail = ({ approval }) =>
  approval.detail && Object.keys(approval.detail).length > 0
    ? html`<${Disclosure} icon="info" label="Raw details">
        <${LogBox}
          label=${`Details of ${approval.ref}`}
          text=${JSON.stringify(approval.detail, null, 2)}
        />
      <//>`
    : null;

/** @param {any} approval - Decision and its available actions */
function hasApprovalAction(approval) {
  const choices = approval.detail?.choices;
  return (
    approval.kind !== 'land' &&
    (approval.kind !== 'approval' || !choices || choices.length > 1)
  );
}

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
export const ApprovalCard = ({
  approval,
  facts = {},
  onDecide,
  denied,
  withdraw,
}) => {
  useTick(DEADLINE_TICK_MS);
  const pending = approval.state === 'pending';
  const open = pending && approval.expiresAt > Date.now();
  const disabled = pending && approval.kind === 'land';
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
      ${
        approval.kind === 'mcp-server' && approval.detail.tool
          ? html`<div>
              <strong>Untrusted tool description</strong>
              <p>${approval.detail.description}</p>
              <strong>Arguments</strong>
              <pre>${JSON.stringify(approval.detail.arguments, null, 2)}</pre>
            </div>`
          : null
      }
      <div class="stack">
        ${disabled ? html`<p>Land is disabled</p>` : null}
        ${
          open && hasApprovalAction(approval)
            ? html`<${Notice} tone=${effect.tone} title="If you approve">
                <p>${effect.text}</p>
              <//>`
            : null
        }
        <${Facts} approval=${approval} facts=${facts} />
      </div>
    </div>
    <${ReviewDetails} approval=${approval} />
    <${RawDetail} approval=${approval} />
    ${open && onDecide ? html`<${Decisions} approval=${approval} onDecide=${onDecide} denied=${denied} withdraw=${withdraw} />` : null}
    ${pending && !open ? html`<p class="muted small">It timed out and counts as denied. It shows as expired shortly.</p>` : null}
  <//>`;
};
