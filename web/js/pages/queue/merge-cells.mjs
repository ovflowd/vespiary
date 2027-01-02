import { CheckNotes } from '../../components/check-history.mjs';
import { CheckPlan } from '../../components/check-plan.mjs';
import { CiChip, CommitHash } from '../../components/ci.mjs';
import { Icon } from '../../components/icons.mjs';
import { IntegrationIcon } from '../../components/integration-icon.mjs';
import { ChangeLink } from '../../components/landing-change.mjs';
import { Tooltip, useTruncated } from '../../components/tooltip.mjs';
import { JobTitle, TruncatedText } from '../../components/truncated-text.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { Time } from '../../components/ui/time.mjs';
import { UserLink } from '../../components/user-link.mjs';
import * as format from '../../lib/format.mjs';
import { classes, html } from '../../lib/html.mjs';
import {
  approval,
  approvalCount,
  company,
  entryLink,
  mostlyLanded,
  queued,
  triesText,
  workText,
} from '../../lib/merge-queue.mjs';
import {
  bareReason,
  lastMissingGrantCheck,
  plainReason,
  reasonSummary,
  retirement,
  statusReason,
} from '../../lib/merge-reasons.mjs';
import { notesOnEntry } from '../../lib/project-checks.mjs';
import { sourceIcon } from '../../lib/project-sources.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { useTick } from '../../lib/use-poll.mjs';
import { needsReconciliation } from './merge-actions.mjs';
import { Grip } from './merge-grip.mjs';
import { RepairDetails } from './repair-details.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { RowProps } from './types.d.ts' */

/**
 * @param {RowProps} props - Work, relation and place in the queue
 * @returns {Markup} The work title cell with its drag handle and source details
 */
export function workCell(props) {
  const { e, index, project, history } = props;
  return html`<th scope="row" class="merge-work">
    <div class="merge-work-layout">
      ${index >= 0 && html`<${Grip} ...${props} />`}
      <div class="merge-work-content">
        <div class="merge-line">
          <${IntegrationIcon}
            kind=${project ? sourceIcon(project) : 'git'}
            size="small"
          />
          <${JobTitle} job=${e} href=${href(jobPath(e.id))} />
        </div>
        <div class="merge-line merge-meta small muted">
          ${
            history
              ? html`<span>Reviewed <${Time} at=${e.reviewedAt} /></span>`
              : html`${e.position && html`<span>#${e.position}</span>`}
                  <span>Age ${format.duration(Date.now() - e.reviewedAt)}</span>
                  <span>Priority ${e.priority}</span>`
          }
          ${
            e.parentId &&
            html`<${Tooltip} content=${`Parent job ${e.parentId}`}
              ><a href=${href(jobPath(e.parentId))}
                ><${Badge} plain>Child<//></a
              ><//
            >`
          }
        </div>
        ${e.repair && html`<${RepairDetails} repair=${e.repair} />`}
      </div>
    </div>
  </th>`;
}

/** Use historical wording for a saved check result. Keep other stored messages
 * available where the row shows plainer words.
 * @param {any} e - Queue entry
 * @returns {(string|false|undefined)[]} Failure lines */
const failureLines = e => {
  const text = bareReason(e.reason);
  const plain = plainReason(e.reason);
  const savedCheck = lastMissingGrantCheck(e.reason);
  const original = !savedCheck && text !== plain && `Original message: ${text}`;
  if (e.category !== 'Retired') {
    return [savedCheck ?? original];
  }
  // Every other retirement replaces the failure with its own reason.
  return e.state === 'removed' && text
    ? [`Earlier failure: ${plain}`, original]
    : [];
};

/** @param {any} e - Queue entry
 * @returns {Markup} Evidence behind the status, or nothing */
function details(e) {
  const lines = [
    ...failureLines(e),
    ...(e.history ?? []),
    e.batchWith?.length && `Batch with ${e.batchWith.join(', ')}`,
    e.gate?.of && `Repairs ${e.gate.of}`,
    e.gate?.reason,
    e.depends?.length && `After ${e.depends.join(', ')}`,
    e.candidate && `Candidate ${e.candidate}`,
    e.observedBase && `Verified tip ${e.observedBase}`,
    e.baseline && `Baseline ${e.baseline.join(', ') || 'No checks configured'}`,
  ].filter(Boolean);
  return lines.length
    ? lines.map((line, i) => html`${i > 0 && html`<br />`}${line}`)
    : null;
}

/** The job that works on an entry, or did so last.
 * @param {{work:{job:string,failed?:boolean,text:string,since?:number,note?:string}}} props - Its state as stored
 * @returns {Markup} The linked job and its work status
 */
function Work({ work }) {
  useTick();
  return html`<div class="merge-job small" data-failed=${work.failed}>
    <a href=${href(jobPath(work.job))}>${workText(work, Date.now())}</a>
    ${work.note && html`<${Reason} text=${work.note} />`}
  </div>`;
}

/** Keeps the status compact and gives the full text room to be read and
 * selected. What a person has to act on shows in full.
 * @param {{text:string,summary?:string,whole?:boolean}} props - Full reason,
 * optional brief wording and whether to show all of it
 * @returns {Markup} The reason and its tooltip
 */
function Reason({ text, summary = text, whole = false }) {
  const shown = whole ? text : summary;
  const [ref, cut] = useTruncated(shown);
  const explained = !whole && (cut || summary !== text);
  return html`<${Tooltip} content=${explained && text} focusable selectable
    ><span
      ref=${ref}
      class=${classes('merge-reason small', !whole && 'truncate')}
      data-explained=${explained}
      tabindex=${explained ? 0 : undefined}
      >${shown}</span
    ><//
  >`;
}

/** @param {any} entry - Failed or blocked queue entry
 * @returns {Markup} Direct links for next steps mentioned by the status */
function reasonLink(entry) {
  const { state, checks, integration, reason, gate } = entry;
  if (state === 'repairing' && !entry.work && gate?.review) {
    return html`<a href=${href(jobPath(gate.review))}>Repair review</a>`;
  }
  if (state !== 'failed') {
    return null;
  }
  const text = bareReason(reason);
  if (text.startsWith('Automatic reintegration disabled')) {
    return html`<a href=${href('/settings/mergeQueue')}
      >Merge queue settings</a
    >`;
  }
  if (
    /lost its connection|lease expired|Git cannot run in its sandbox|No space left on device|ENOSPC|process of the job on .+ ended without a result|commit made on .+ does not have the signature/u.test(
      text
    )
  ) {
    return html`<a href=${href('/nodes')}>Check nodes</a>`;
  }
  if (entry.work) {
    return null;
  }
  if (checks?.length) {
    return html`<a href=${href(jobPath(checks.at(-1)))}>Candidate log</a>`;
  }
  return integration
    ? html`<a href=${href(jobPath(integration))}>Integration log</a>`
    : null;
}

const tones = /** @type {Record<string,string>} */ ({
  failed: 'danger',
  blocked: 'warn',
  approved: 'ok',
});

/** @param {any} e - Queue entry
 * @returns {boolean} Whether it cannot go on by itself */
const isBlocked = e =>
  needsReconciliation(e) ||
  e.state === 'needs decision' ||
  (e.state === 'waiting' && e.status?.startsWith('Blocked'));

/** @param {any} e - Queue entry
 * @param {{id:string,text:string}|undefined} front - Lane status
 * @param {Map<string,any>} byId - Lane entries
 * @returns {string} Progress or the reason this entry waits */
function rowReason(e, front, byId) {
  return e.state === 'checking' && front && front.id === e.id && !e.work
    ? front.text
    : statusReason(e, byId);
}

/**
 * @param {RowProps & {active:boolean}} props - Entry and whether it runs now
 * @returns {Markup} The merge state cell with its badge and details
 */
export function statusCell({ e, active, byId, known, lane }) {
  const visible = queued(e) ? 'waiting' : e.state;
  const status = isBlocked(e) ? 'blocked' : visible;
  const reason = rowReason(e, lane.front, byId);
  const link = reasonLink(e);
  const tries = triesText(e, Date.now());
  const approvals = approvalCount(e);
  const notes = [mostlyLanded(e), company(e)].filter(Boolean);
  return html`<td class="merge-state">
    <div class="merge-line merge-meta small muted">
      <${Badge}
        detail=${details(e)}
        tone=${active ? 'info' : (tones[status] ?? 'neutral')}
        >${format.sentenceCase(status)}<//
      >
      ${tries && html`<span>${tries}</span>`}
    </div>
    ${e.branchWarning && html`<strong>${e.branchWarning}</strong>`}
    ${reason && html`<${Reason} text=${reason} summary=${reasonSummary(reason)} whole=${Boolean(e.needsPerson || e.landingDenied)} />`}
    <${CheckNotes} notes=${notesOnEntry(known, e)} />
    <${CheckPlan} plan=${e.plan} candidate=${e.candidate} />
    ${approvals && html`<div class="small muted">${approvals}</div>`}
    ${link && html`<div class="small">${link}</div>`}
    ${e.work && html`<${Work} work=${e.work} />`}
    ${notes.map(note => html`<div class="small muted">${note}</div>`)}
  </td>`;
}

/**
 * @param {RowProps} props - Replaced entry
 * @returns {Markup} A link to the entry or job that superseded this work
 */
function replacement({ e, byId }) {
  const next = byId.get(e.supersededBy);
  const title = next?.title ?? e.supersededBy;
  return html`<${TruncatedText} text=${title}
    ><a
      href=${next ? entryLink({ id: next.id, target: e.target }) : href(jobPath(e.supersededBy))}
      >${title}</a
    ><//
  >`;
}

/** @param {any} e - Retired entry
 * @returns {string} That it landed without a person, where it did */
const byOrchestrator = ({ state, actor }) =>
  state === 'landed' && actor === 'orchestrator'
    ? 'Approved by the orchestrator. '
    : '';

/**
 * @param {RowProps} props - Retired entry and its audit record
 * @returns {Markup} The retirement status and details for the entry
 */
export function retiredCell(props) {
  const { e, records, recorded } = props;
  const { label, tone, why } = retirement(e);
  const record = records?.get(e.id);
  const at = record?.at ?? e.leftAt;
  const removed = e.state === 'removed';
  const by =
    removed &&
    record &&
    html`<${UserLink} actor=${record.actor} personId=${record.personId} />`;
  const missing = removed
    ? 'Who and when are no longer on record'
    : 'Time not recorded';
  return html`<td class="merge-state">
    <div class="merge-line merge-meta small muted">
      <${Badge} detail=${details(e)} tone=${tone}>${label}<//>
      ${at ? html`<${Time} at=${at} />` : recorded && missing}
    </div>
    <div class="merge-line merge-meta small">
      ${(!removed || record) && html`<${Reason} text=${byOrchestrator(e) + why} />`}
      ${by} ${e.state === 'superseded' && e.supersededBy && replacement(props)}
    </div>
    <${CheckPlan} plan=${e.plan} candidate=${e.candidate} />
  </td>`;
}

/** @param {any} entry - Reviewed work
 * @returns {Markup} The review job and its verdict */
function reviewBadge({ review, verdict }) {
  const tone = verdict ? 'warn' : 'neutral';
  return html`<a href=${href(jobPath(review))}
    ><${Badge} plain tone=${verdict === 'APPROVED' ? 'ok' : tone}
      >${verdict ? `Review: ${format.reviewVerdictLabel(verdict)}` : 'Review'}<//
    ></a
  >`;
}

/**
 * @param {RowProps} props - Reviewed or landed commit, and the review of open work
 * @returns {Markup} The landing commit and any linked history
 */
export function commitCell({ e, lane, history }) {
  const landed =
    history && e.state.startsWith('landed') ? e.candidate : undefined;
  const decision = history ? '' : approval(e, lane);
  return html`<td class="merge-commit">
    <div class="merge-line merge-commit-head small">
      <${CommitHash}
        sha=${landed ? e.candidate : e.head}
        base=${landed ? undefined : e.base}
        url=${landed && e.commitRoot ? e.commitRoot + e.candidate : undefined}
        label=${landed ? 'Copy landed SHA' : 'Copy reviewed SHA'}
      />
      ${e.change && html`<${ChangeLink} change=${e.change} compact />`}
    </div>
    <div class="merge-line merge-checks">
      ${!history && reviewBadge(e)}
      <${CiChip} ci=${e.ci} />
    </div>
    ${decision && html`<div class="merge-line small muted"><${Icon} name="git-merge" />${decision}</div>`}
  </td>`;
}
