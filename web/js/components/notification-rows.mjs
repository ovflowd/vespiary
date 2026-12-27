import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { inboxOpen as open } from '../lib/chat/state.mjs';
import { ago } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { afterRow } from '../lib/list-focus.mjs';
import { href } from '../lib/router.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { needsSignIn } from './account-status.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { CiActions } from './ci.mjs';
import { Icon } from './icons.mjs';
import { JobNoticeAction } from './job-actions.mjs';
import { inlineMarkdown } from './markdown.mjs';
import { textOfMarkdown } from './markdown/parse.mjs';
import { icons, Occurrences } from './notification-controls.mjs';
import { ProjectLink } from './project-link.mjs';
import { ActionsCell } from './row-actions.mjs';
import { reviewExisting } from './terms.mjs';
import { Toggletip, Tooltip } from './tooltip.mjs';
import { workTitle } from './truncated-text.mjs';
import { Badge, severityTone } from './ui/badge.mjs';
import { Time } from './ui/time.mjs';
import { UserLink } from './user-link.mjs';

/** @import { Project } from './project-link.mjs' */
/** @import { VNode } from 'preact' */
/** @import {Markup} from '../types.d.ts' */
/** @import {Entry, Change} from './notifications.mjs' */

const labels = new Map([
  ['approval', 'Review approval'],
  ['request', 'View request'],
  ['job', 'Open job'],
  ['terms', 'Review terms'],
  ['account', 'Re-authorize'],
  ['security', 'View security alert'],
  ['update', 'View updates'],
  ['node', 'View nodes'],
  ['ci', 'View CI failure'],
  ['doctor', 'Open settings'],
]);

/**
 * The text of a row's main link.
 * @param {Entry} row - Notification
 * @returns {string} Link text
 */
const actionLabel = row => {
  if (row.path.startsWith('/jobs/')) {
    return 'Open job';
  }
  if (row.kind === 'account') {
    if (row.path.includes('?reauthorize=')) {
      return 'Re-authorize';
    }
    return row.account && needsSignIn(row.account) ? 'Sign in' : 'Open';
  }
  return labels.get(row.kind) ?? 'View details';
};

/**
 * Load the viewer's project list only when a row refers to one.
 * @param {Entry[]} items - Visible rows
 * @returns {Map<string,Project>} Visible projects
 */
export const useInboxProjects = items => {
  const hasProjects = items.some(row => row.projectId);
  const projects = useResource(
    signal =>
      hasProjects ? api.get('/projects', { signal }) : Promise.resolve(null),
    [hasProjects]
  );
  return new Map(
    (projects.data?.projects ?? []).map((/** @type {any} */ project) => [
      project.id,
      project,
    ])
  );
};

/** @param {Entry} row - Notification
 * @returns {string|undefined} Group label for actionable alerts */
export const alertSummary = row =>
  row.kind !== 'job' && row.actionable && row.history?.length
    ? row.summary
    : undefined;

/**
 * @param {{row:Entry,active?:boolean,check?:Markup,project?:Project,change:Change}} props - Notice, its resolved project and state writer
 * @returns {Markup} A single destination with independent controls
 */
export const Row = ({ row, project, change, active, check }) => {
  const [expanded, expand] = useState(false);
  /** Follow the target even when saving the read state fails. */
  const visit = () => {
    if (!row.read) {
      change('read', row.key);
    }
    open.value = false;
  };
  const quiet = !row.actionable;
  /** The optimistic feed removes this row before the write completes. */
  const dismiss = () => {
    const focus = afterRow(
      '.inbox-row',
      row.key,
      '.inbox-row-actions a, .inbox-row-actions button',
      document.querySelector('.inbox-attention h3')
    );
    change('dismiss', row.key);
    // Run before a delayed opening frame can focus the panel close button.
    queueMicrotask(focus);
  };
  const actions = html`<div
    class="inbox-row-actions control-row"
    data-size="small"
  >
    ${!quiet && html`<${Destination} ...${{ row, visit, expanded, expand }} />`}
    ${
      !check &&
      !row.review &&
      html`
        <${More} ...${{ row, project, change, expanded, expand }} />
        <${IconButton} icon="close" label="Dismiss" onClick=${dismiss} />
      `
    }
  </div>`;
  return html`<tr
    class="inbox-row"
    data-row=${row.key}
    data-kind=${row.kind}
    data-read=${String(row.read)}
    data-tone=${row.severity}
    data-quiet=${quiet || undefined}
  >
    ${active && html`<td class="select-cell">${check}</td>`}
    <td class="inbox-status">
      <span class="inbox-symbol" data-tone=${quiet ? undefined : row.severity}
        ><${Icon} name=${icons[row.kind] ?? 'bell'}
      /></span>
      <${Badge} tone=${severityTone(row.severity)}>${row.severity}<//>
    </td>
    <td>
      <${RowCopy} ...${{ row, project, visit, expanded }} />
      <${History} row=${row} expanded=${expanded} visit=${visit} />
    </td>
    <${ActionsCell}>${actions}<//>
  </tr>`;
};

/** @param {{row:Entry,visit:()=>void,expanded:boolean,expand:(value:boolean)=>void}} props - Row actions
 * @returns {Markup} Main destination or group controls */
const Destination = ({ row, visit, expanded, expand }) => {
  if (alertSummary(row)) {
    return html`<button
      class="small"
      aria-expanded=${expanded}
      onClick=${() => expand(!expanded)}
    >
      ${expanded ? 'Hide alerts' : 'View alerts'}
    </button>`;
  }
  if (row.review) {
    return html`<${ActionButton}
      opensDialog
      class="small"
      onClick=${() => reviewExisting([/** @type {any} */ (row.review)])}
      >Review terms<//
    >`;
  }
  return (
    row.path &&
    html`<a class="button small" href=${href(row.path)} onClick=${visit}
      >${actionLabel(row)}</a
    >`
  );
};

/** @param {{row:Entry,expanded:boolean,visit:()=>void}} props - Activity group
 * @returns {Markup} Earlier posts with their own destinations */
const History = ({ row, expanded, visit }) =>
  expanded &&
  row.history &&
  html`<ul
    class="inbox-review"
    aria-label=${row.actionable ? 'Alerts' : 'Earlier activity'}
  >
    ${(row.actionable ? [row, ...row.history] : row.history).map(
      line =>
        html`<li key=${line.key}>
          <a href=${href(line.path)} onClick=${visit}
            >${inlineMarkdown(line.title)}</a
          >
          <time datetime=${new Date(line.at).toISOString()}
            >${ago(line.at)}</time
          >
          <div>${inlineMarkdown(line.detail)}</div>
        </li>`
    )}
  </ul>`;

/** @param {{row:Entry,project?:Project,change:Change,expanded:boolean,expand:(value:boolean)=>void}} props - Secondary actions
 * @returns {Markup} Overflow controls */
const More = ({ row, project, change, expanded, expand }) => {
  const grouped = alertSummary(row);
  const markRead = grouped ? 'Mark group read' : 'Mark read';
  return html`<${Toggletip}
    label=${`More options for ${grouped ?? row.title}`}
    icon=${html`<${Icon} name="more" />`}
    closeOnSelect
    alignEnd
  >
    <div class="stack">
      <${CiActions} target=${row.ci} />
      ${row.path && html`<${JobNoticeAction} ...${{ row, project, change, title: workTitle(row.title) }} />`}
      ${!grouped && !!row.history?.length && html`<button class="small" aria-expanded=${expanded} onClick=${() => expand(!expanded)}>${expanded ? 'Hide earlier activity' : 'Show earlier activity'}</button>`}
      <button
        class="small"
        onClick=${() => change(row.read ? 'unread' : 'read', row.key)}
      >
        ${row.read ? 'Mark unread' : markRead}
      </button>
    </div>
  <//>`;
};

/**
 * News needs no button: its title is the link.
 * @param {Entry} row - Notification
 * @param {()=>void} visit - Marks it read and closes the panel
 * @returns {{label:string,title:VNode<any>}} Plain and shown title
 */
const headingOf = (row, visit) => {
  const text = row.kind === 'job' ? workTitle(row.title) : row.title;
  if (!row.actionable && row.path) {
    return {
      label: textOfMarkdown(text),
      title: html`<a class="inbox-title" href=${href(row.path)} onClick=${visit}
        >${inlineMarkdown(text, true)}</a
      >`,
    };
  }
  const grouped = alertSummary(row);
  return {
    label: grouped ?? textOfMarkdown(text),
    title: html`<strong class="inbox-title" tabindex="0"
      >${grouped ?? inlineMarkdown(text)}</strong
    >`,
  };
};

/** @param {{row:Entry,project?:Project,visit:()=>void,expanded:boolean}} props - Notification context
 * @returns {Markup} Readable title, timestamp and detail */
function RowCopy({ row, project, visit, expanded }) {
  const grouped = alertSummary(row);
  const { label, title } = headingOf(row, visit);
  return html`<div class="inbox-copy">
    <span class="sr-only"
      >${row.read ? 'Read' : 'Unread'}, ${row.severity}, ${row.kind}.
    </span>
    <${Tooltip} content=${label} description=${false} toggleOnClick=${false}>
      ${title}
    <//>
    <div class="inbox-meta">
      <${Time} at=${row.at} title=${new Date(row.at).toLocaleString()} />
    </div>
    ${
      !grouped &&
      html`<p data-expanded=${String(expanded)}>
        ${inlineMarkdown(row.detail, false)}${row.requestedBy ? html` · Asked by <${UserLink} personId=${row.requesterPersonId} actor=${row.requestedBy} />` : null}
      </p>`
    }
    <div class="inbox-row-footer">
      <div
        class="inbox-buttons control-row"
        data-size="small"
        data-project=${row.projectId ? 'true' : undefined}
      >
        ${row.projectId && html`<${ProjectLink} project=${project} fallback=${row.projectName ?? row.projectId} onClick=${visit} />`}
        ${row.personName && row.personId && html`<a href=${href('/people')} onClick=${visit}>${row.personName}</a>`}
        ${!grouped && (row.kind !== 'job' && row.history?.length ? row.summary : html`<${Occurrences} row=${row} />`)}
      </div>
    </div>
  </div>`;
}
