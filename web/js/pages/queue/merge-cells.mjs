import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { CiChip, ReviewedCommit } from '../../components/ci.mjs';
import { IntegrationIcon } from '../../components/integration-icon.mjs';
import { ChangeLink } from '../../components/landing-change.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import { JobTitle, TruncatedText } from '../../components/truncated-text.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { Time } from '../../components/ui/time.mjs';
import { UserLink } from '../../components/user-link.mjs';
import * as format from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import {
  approval,
  company,
  entryLink,
  mostlyLanded,
  queued,
  triesText,
  workText,
} from '../../lib/merge-queue.mjs';
import {
  approvalCount,
  bareReason,
  plainReason,
  retirement,
  statusReason,
} from '../../lib/merge-reasons.mjs';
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
    <div class="merge-line">
      ${index >= 0 && html`<${Grip} ...${props} />`}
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
          ><a href=${href(jobPath(e.parentId))}><${Badge} plain>Child<//></a><//
        >`
      }
    </div>
    ${e.repair && html`<${RepairDetails} repair=${e.repair} />`}
  </th>`;
}

/** The stored message stays available where the row shows plainer words.
 * @param {any} e - Queue entry
 * @returns {(string|false|undefined)[]} Failure lines */
const failureLines = e => {
  const text = bareReason(e.reason);
  const plain = plainReason(e.reason);
  const original = text !== plain && `Original message: ${text}`;
  if (e.category !== 'Retired') {
    return [original];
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
    ${work.note && html`<span class="muted">${work.note}</span>`}
  </div>`;
}

/** Long reasons end after three lines and continue in a tooltip, but not what a
 * person has to do.
 * @param {{text:string,whole?:boolean}} props - Plain reason
 * @returns {Markup} The reason text with a tooltip when clipped
 */
function Reason({ text, whole }) {
  const box = useRef(/** @type {HTMLDivElement|null} */ (null));
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const node = box.current;
    if (!node) {
      return undefined;
    }
    /** Recheck after a resize or a live update.
     * @returns {void} No value
     */
    const measure = () => setCut(node.scrollHeight > node.clientHeight + 1);
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, [text]);
  return html`<${Tooltip} content=${cut && text}
    ><div
      ref=${box}
      class="merge-reason small"
      data-whole=${whole}
      tabindex=${cut ? 0 : undefined}
    >
      ${text}
    </div><//
  >`;
}

const tones = /** @type {Record<string,string>} */ ({
  failed: 'danger',
  blocked: 'warn',
  approved: 'ok',
});

/**
 * @param {RowProps & {active:boolean}} props - Entry and whether it runs now
 * @returns {Markup} The merge state cell with its badge and details
 */
export function statusCell({ e, active, byId }) {
  const blocked =
    needsReconciliation(e) ||
    e.state === 'needs decision' ||
    (e.state === 'waiting' && e.status?.startsWith('Blocked'));
  const visible = queued(e) ? 'waiting' : e.state;
  const status = blocked ? 'blocked' : visible;
  const reason = statusReason(e, byId);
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
    ${reason && html`<${Reason} text=${reason} whole=${Boolean(e.needsPerson || e.landingDenied)} />`}
    ${approvals && html`<div class="small muted">${approvals}</div>`}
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
      ${(!removed || record) && html`<span class="merge-why">${why}</span>`}
      ${by} ${e.state === 'superseded' && e.supersededBy && replacement(props)}
    </div>
  </td>`;
}

/**
 * @param {RowProps} props - Reviewed or landed commit, and the review of open work
 * @returns {Markup} The landing commit and any linked history
 */
export function commitCell({ e, lane, history }) {
  const landed = history && e.state.startsWith('landed') && e.candidate;
  const short = e.candidate?.slice(0, 7);
  const tone = e.verdict ? 'warn' : 'neutral';
  const decision = approval(e, lane);
  return html`<td class="merge-commit">
    <div class="merge-line">
      ${
        landed
          ? html`<code
                >${e.commitRoot ? html`<a href=${e.commitRoot + e.candidate}>${short}</a>` : short}</code
              ><${CiChip} ci=${e.ci} />`
          : html`<${ReviewedCommit} entry=${e} />`
      }
    </div>
    ${
      !history &&
      html`<div class="merge-line small">
        <a href=${href(jobPath(e.review))}
          ><${Badge} plain tone=${e.verdict === 'APPROVED' ? 'ok' : tone}
            >${e.verdict ? `Review: ${format.reviewVerdictLabel(e.verdict)}` : 'Review'}<//
          ></a
        >
        ${decision && html`<span>${decision}</span>`}
      </div>`
    }
    ${e.change && html`<div class="small"><${ChangeLink} change=${e.change} /></div>`}
  </td>`;
}
