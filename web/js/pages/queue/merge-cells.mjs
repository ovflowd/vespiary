import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { CiChip, ReviewedCommit } from '../../components/ci.mjs';
import { Icon } from '../../components/icons.mjs';
import { IntegrationIcon } from '../../components/integration-icon.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import { JobTitle, TruncatedText } from '../../components/truncated-text.mjs';
import { Badge, Time } from '../../components/ui.mjs';
import { UserLink } from '../../components/user-link.mjs';
import * as format from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import {
  approval,
  entryLink,
  progress,
  queued,
} from '../../lib/merge-queue.mjs';
import {
  bareReason,
  plainReason,
  retirement,
  statusReason,
} from '../../lib/merge-reasons.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { sourceIcon } from '../projects/sources.mjs';
import { needsReconciliation } from './merge-actions.mjs';
import { RepairDetails } from './repair-details.mjs';

/** @import { RowProps } from './merge-table.mjs' */

/** @param {RowProps} props - Drag source */
const grip = ({ e, drag }) =>
  html`<${Tooltip}
    content="Drag to reorder or use Alt + ↑ / ↓ in this row"
    toggleOnClick=${false}
    ><span
      tabindex="0"
      role="img"
      aria-label="Reorder"
      class="merge-grip"
      draggable="true"
      onDragStart=${(/** @type {DragEvent} */ event) => {
        drag.current = e.id;
        event.dataTransfer?.setData('text/plain', e.id);
      }}
      onDragEnd=${() => {
        drag.current = '';
      }}
      ><${Icon} name="menu" /></span
  ><//>`;

/** @param {RowProps} props - Work, relation and place in the queue */
export function workCell(props) {
  const { e, index, project, history } = props;
  return html`<td class="merge-work">
    <div class="merge-line">
      ${index >= 0 && grip(props)}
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
  </td>`;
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
 * @returns {import('../../types.d.ts').Markup} Evidence behind the status, or nothing */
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

/** @param {any} e - Entry with an attempt
 * @returns {string} Attempt and time until the next one */
function attempts(e) {
  if (!e.attempt) {
    return '';
  }
  const seconds = Math.max(0, Math.ceil((e.retryAt - Date.now()) / 1000));
  const limit = e.limit ? ` of ${e.limit}` : '';
  const next = e.retryAt ? ` · Next retry in ${seconds}s` : '';
  return `Attempt ${e.attempt}${limit}${next}`;
}

/** Long reasons end after three lines and continue in a tooltip.
 * @param {{text:string}} props - Plain reason */
function Reason({ text }) {
  const box = useRef(/** @type {HTMLDivElement|null} */ (null));
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const node = box.current;
    if (!node) {
      return undefined;
    }
    /** Recheck after a resize or a live update. */
    const measure = () => setCut(node.scrollHeight > node.clientHeight + 1);
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, [text]);
  return html`<${Tooltip} content=${cut && text}
    ><div ref=${box} class="merge-reason small" tabindex=${cut ? 0 : undefined}>
      ${text}
    </div><//
  >`;
}

const tones = /** @type {Record<string,string>} */ ({
  failed: 'danger',
  blocked: 'warn',
  approved: 'ok',
});

/** @param {RowProps & {active:boolean}} props - Entry and whether it runs now */
export function statusCell({ e, active, byId }) {
  const blocked =
    needsReconciliation(e) ||
    e.state === 'needs decision' ||
    (e.state === 'waiting' && e.status?.startsWith('Blocked'));
  const visible = queued(e) ? 'waiting' : e.state;
  const status = blocked ? 'blocked' : visible;
  const reason = statusReason(e, byId);
  const notes = [...progress(e), attempts(e)].filter(Boolean);
  return html`<td class="merge-state">
    <${Badge}
      detail=${details(e)}
      tone=${active ? 'info' : (tones[status] ?? 'neutral')}
      >${format.sentenceCase(status)}<//
    >
    ${reason && html`<${Reason} text=${reason} />`}
    ${notes.map(note => html`<div class="small muted">${note}</div>`)}
  </td>`;
}

/** @param {RowProps} props - Replaced entry */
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

/** @param {RowProps} props - Retired entry and its audit record */
export function retiredCell(props) {
  const { e, records, recorded } = props;
  const { label, tone, why } = retirement(e);
  const record = records?.get(e.id);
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
      ${record ? html`<${Time} at=${record.at} />` : recorded && missing}
    </div>
    <div class="merge-line merge-meta small">
      ${(!removed || record) && html`<span class="merge-why">${why}</span>`}
      ${by} ${e.state === 'superseded' && e.supersededBy && replacement(props)}
    </div>
  </td>`;
}

/** @param {RowProps} props - Reviewed or landed commit, and the review of open work */
export function commitCell({ e, lane, history }) {
  const landed = history && e.state.startsWith('landed') && e.candidate;
  const short = e.candidate?.slice(0, 7);
  const tone = e.verdict ? 'warn' : 'neutral';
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
            >${e.verdict ? format.reviewVerdictLabel(e.verdict) : 'Review'}<//
          ></a
        >
        <span>${approval(e, lane)}</span>
      </div>`
    }
  </td>`;
}
