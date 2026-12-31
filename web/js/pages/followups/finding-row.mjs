import { useState } from 'preact/hooks';

import { DetailsButton } from '../../components/details-button.mjs';
import { RelatedRunAgain } from '../../components/job-actions.mjs';
import { Markdown } from '../../components/markdown.mjs';
import { ActionsCell } from '../../components/row-actions.mjs';
import { SkeletonText } from '../../components/skeleton.mjs';
import { JobTitle, TruncatedText } from '../../components/truncated-text.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Time } from '../../components/ui/time.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { api } from '../../lib/api.mjs';
import { sentenceCase } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { selectionCheckbox } from '../../lib/selection-checkbox.mjs';
import { usePrefixedId } from '../../lib/use-prefixed-id.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { FindingActions, maySteer, MoreActions } from './actions.mjs';
import { followupEvents } from './events.mjs';
import { classLabel, siteOf, statusOf } from './filters.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** Rules of bugs that no review filed, so there is no review to open. */
const NOTICED = new Set([
  'learned',
  'noticed',
  'noticed-by-job',
  'outside-report',
]);
/**
 * @typedef {{id: string; groupId?: string; site?: string; project: string; projectId: string;
 * privateContext?: boolean; canExport?: boolean}} FindingSelection
 */

/**
 * @param {any} item - A single row or the representative of a closed group
 * @returns {FindingSelection[]} The individually selectable occurrences of a
 * grouped finding
 */
export function occurrences(item) {
  return (
    item.selection?.map((/** @type {string} */ id) => ({
      id,
      site:
        item.selectionSites?.[id] ??
        (id === item.id ? siteOf(item) : 'Follow-up'),
      groupId: item.groupId,
      project: item.project,
      projectId: item.projectId,
      privateContext: item.privateContext,
      canExport: item.canExport,
    })) ?? [item]
  );
}

/**
 * @param {{first:any,row:(item:any)=>any,colspan:number}} props - Load evidence on disclosure
 * @returns {Markup} Expanded occurrence rows or the loading or error row
 */
function Members({ first, row, colspan }) {
  const params = new URLSearchParams({
    grouped: 'page',
    groupId: first.groupId,
    status: statusOf(first),
    limit: '1',
  });
  const { data, error } = useResource(
    signal => api.get(`/followups?${params}`, { signal }),
    [String(params), first.selection.join()],
    { events: followupEvents }
  );
  return data
    ? data.items.map(row)
    : html`<tr>
        <td colspan=${colspan}>
          ${error ? html`<${ErrorNotice} error=${error} />` : html`<${SkeletonText} count=${1} label="Group findings" />`}
        </td>
      </tr>`;
}

/**
 * @param {{members:any[],filtered:boolean,selection:(members:any[])=>{checked:boolean,partial:boolean,toggle:((event:MouseEvent)=>void)|null},columnCount:number,decide?:boolean,detail:boolean,selectable?:boolean,refresh:()=>void}} props - Server group
 * @returns {Markup} A single finding row or an expandable group of related
 * findings
 */
export function FindingGroup({ members, filtered, selection, ...props }) {
  const [expanded, expand] = useState(filtered);
  const id = usePrefixedId('finding-group');
  const first = members[0];
  const entries = members.flatMap(occurrences);
  const { checked, partial, toggle } = selection(entries);
  /**
   * @param {any} item - One occurrence
   * @returns {Markup} The row for one occurrence with its selection state
   */
  const row = item =>
    html`<${FindingRow}
      key=${item.id}
      ...${props}
      ...${selection([item])}
      item=${item}
    />`;
  if (entries.length === 1) {
    return row(first);
  }
  const { location, class: category } = first.finding;
  const site = `${location.file}:${location.symbol || location.line}`;
  return html`<tr>
      ${props.selectable && html`<td class="select-cell">${toggle && selectionCheckbox({ label: `Select group ${site}`, checked, indeterminate: partial, onChange: toggle })}</td>`}
      <td colspan=${props.columnCount - 1} class="finding-group break-anywhere">
        <div class="row">
          <${Badge}>${entries.length} findings<//>
          <strong>${first.project} · ${classLabel(category)}</strong
          ><code>${site}</code>
          ${filtered && html`<span>${members.filter(i => i.matches).length} matching</span>`}
        </div>
      </td>
      <${ActionsCell}>
        ${maySteer(first) && statusOf(first) === 'Open' && html`<${FindingActions} items=${entries} group=${first} name=${site} refresh=${props.refresh} />`}
        <${DetailsButton}
          of=${site}
          expanded=${expanded}
          controls=${id}
          onClick=${() => expand(!expanded)}
        />
      <//>
    </tr>
    <tr hidden=${!expanded} id=${id}>
      <td colspan=${props.columnCount + Number(Boolean(props.selectable))}>
        ${expanded && html`<strong>${classLabel(category)} · ${entries.length} occurrences</strong>`}
      </td>
    </tr>
    ${expanded && (first.selection ? html`<${Members} first=${first} row=${row} colspan=${props.columnCount + Number(Boolean(props.selectable))} />` : members.map(row))}`;
}

/**
 * @param {{item:any,detail:boolean,decide?:boolean,columnCount:number,checked:boolean,selectable?:boolean,toggle:((event:MouseEvent)=>void)|null,refresh:()=>void}} props - One finding
 * @returns {Markup} A finding's main row and expandable details
 */
export function FindingRow({
  item,
  detail,
  decide,
  columnCount,
  checked,
  selectable,
  toggle,
  refresh,
}) {
  const [expanded, expand] = useState(detail);
  const id = usePrefixedId('finding-details');
  const f = item.finding;
  const file = siteOf(item);
  const code = html`<code>${file}</code>`;
  const open = maySteer(item) && statusOf(item) === 'Open';
  return html`<tr>
      ${selectable && html`<td class="select-cell">${toggle && selectionCheckbox({ label: `Select ${file}`, checked, onChange: toggle })}</td>`}
      <td>
        <${Badge}
          tone=${{ critical: 'danger', high: 'danger', medium: 'warn' }[String(f.severity)] ?? 'neutral'}
          >${sentenceCase(f.severity)}<//
        >
      </td>
      ${!decide && html`<td><${Badge} plain>${classLabel(f.class)}<//></td>`}
      <${Summary} item=${item} decide=${decide} />
      ${!decide && html`<${FindingSource} item=${item} />`}
      <td class="finding-location">
        <${TruncatedText} text=${file}>
          ${item.fileUrl ? html`<a href=${item.fileUrl}>${code}</a>` : code}
        <//>
      </td>
      ${!decide && html`<td class="finding-age"><${Time} at=${item.createdAt} /></td>`}
      <${ActionsCell}>
        ${open && html`<${FindingActions} items=${[item]} name=${file} labelled=${decide} refresh=${refresh} />`}
        ${item.issueUrl && html`<a href=${item.issueUrl}>Exported issue</a>`}
        <${MoreActions} item=${item} refresh=${open ? refresh : undefined} />
        <${DetailsButton}
          of=${file}
          expanded=${expanded}
          controls=${id}
          onClick=${() => expand(!expanded)}
        />
      <//>
    </tr>
    <${FindingDetail}
      id=${id}
      expanded=${expanded}
      item=${item}
      file=${file}
      colspan=${columnCount + Number(Boolean(selectable))}
    />`;
}

/**
 * @param {{item:any,decide?:boolean}} props - The defect, with what a person decides or why it closed
 * @returns {Markup} The cell with the finding's project and summary
 */
const Summary = ({ item, decide }) =>
  html`<td class="finding-summary">
    ${decide && html`<small class="muted">${item.project}</small>`}
    ${item.matches === false && html`<small>Outside filters</small>`}
    <${TruncatedText} text=${item.finding.suggestion} multiline
      ><span class="finding-title">${item.finding.suggestion}</span><//
    >
    ${item.needsPerson && html`<strong class="finding-reason">${item.needsPerson}</strong>`}
    ${item.jobId && html`<small class="finding-reason"><a href=${href(jobPath(item.jobId))}>${item.jobTitle || 'Fix job'}</a>${item.jobState && !item.dismissedAt && ` · ${sentenceCase(item.jobState)}`}</small>`}
    ${item.dismissedAt && item.dismissalReason && html`<small class="finding-reason muted">${item.dismissalReason}</small>`}
  </td>`;

/**
 * @param {string} rule - Why the finding was filed
 * @returns {Markup | string} Where it is from
 */
const filedBy = rule => {
  if (rule === 'learned') {
    return 'Learned from the checks';
  }
  return NOTICED.has(rule)
    ? 'Noticed outside a review'
    : html`Filed by <${UserLink} actor="review-autopilot" />`;
};

/**
 * @param {{id:string,expanded:boolean,item:any,file:string,colspan:number}} props - Evidence and history
 * @returns {Markup} The expandable row with the finding's context
 */
function FindingDetail({ id, expanded, item, file, colspan }) {
  if (!expanded) {
    return html`<tr id=${id} hidden>
      <td colspan=${colspan}></td>
    </tr>`;
  }
  const f = item.finding;
  return html`<tr id=${id}>
    <td colspan=${colspan}>
      <div class="stack finding-detail break-anywhere">
        <strong
          >${item.project} ·
          ${classLabel(f.class)}${item.recurrence > 1 ? ` · ${item.recurrence} like it` : ''}</strong
        >
        <span
          >${[file, f.location.component, f.location.symbol, ...[f.origin, f.reachable, item.rule].map(text => text?.replaceAll('-', ' '))].filter(Boolean).join(' · ')}</span
        >
        <strong>Reproduction</strong
        ><${Markdown} source=${f.reproduction || 'Unavailable'} />
        <strong>Suggestion</strong><${Markdown} source=${f.suggestion} />
        <div class="row control-row">
          ${item.workId && html`<a href=${href(jobPath(item.workId))}>Work item</a><${RelatedRunAgain} id=${item.workId} />`}
          ${!NOTICED.has(item.rule) && html`<a href=${href(jobPath(item.reviewId))}>Review report</a><${RelatedRunAgain} id=${item.reviewId} />`}
        </div>
        <div class="row">
          ${filedBy(item.rule)}
          <${Time} at=${item.createdAt} />
          ${item.reports > 1 && html`<span>Reported ${item.reports} times, last <${Time} at=${item.seenAt} /></span>`}
          ${item.dismissedAt && html`Closed by <${UserLink} actor=${item.dismissedBy || 'Unknown'} /> <${Time} at=${item.dismissedAt} />`}
        </div>
      </div>
    </td>
  </tr>`;
}

/**
 * @param {{item:any}} props - Work item and review links
 * @returns {Markup} The cell linking to the source job or review
 */
function FindingSource({ item }) {
  return html`<td class="finding-source">
    <div class="row-actions">
      ${
        item.workId
          ? html`<${JobTitle}
              job=${{ title: item.workTitle || 'Work item' }}
              href=${href(jobPath(item.workId))}
              class="badge"
            />`
          : html`<span class="muted">No job</span>`
      }
      ${
        !NOTICED.has(item.rule) &&
        html`<a href=${href(jobPath(item.reviewId))} aria-label="Review report"
          ><${Badge} plain>Review<//></a
        >`
      }
    </div>
  </td>`;
}
