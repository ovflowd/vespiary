import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { inboxOpen as open } from '../lib/chat.mjs';
import { ago } from '../lib/format.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { href } from '../lib/router.mjs';
import { needsSignIn } from './account-status.mjs';
import { ActionButton, IconButton } from './buttons.mjs';
import { CiActions } from './ci.mjs';
import { Icon } from './icons.mjs';
import { JobNoticeAction } from './job-actions.mjs';
import { inlineMarkdown } from './markdown.mjs';
import { textOfMarkdown } from './markdown/parse.mjs';
import { icons, Occurrences } from './notification-controls.mjs';
import { ProjectLink } from './project-link.mjs';
import { reviewExisting } from './terms.mjs';
import { Toggletip, Tooltip } from './tooltip.mjs';
import { workTitle } from './truncated-text.mjs';
import { Time } from './ui.mjs';
import { UserLink } from './user-link.mjs';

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
 * @returns {Map<string,import('./project-link.mjs').Project>} Visible projects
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
 * @param {{row:Entry,check?:import('../types.d.ts').Markup,project?:import('./project-link.mjs').Project,change:Change}} props - Notice, its resolved project and state writer
 * @returns {Markup} A single destination with independent controls
 */
export const Row = ({ row, project, change, check }) => {
  const [expanded, expand] = useState(false);
  /** Follow the target even when saving the read state fails. */
  const visit = () => {
    if (!row.read) {
      change('read', row.key);
    }
    open.value = false;
  };
  const actions = html`<div
    class="inbox-row-actions control-row"
    data-size="small"
  >
    <${Destination} ...${{ row, visit, expanded, expand }} />
    ${
      !check &&
      !row.review &&
      html`
        <${More} ...${{ row, project, change, expanded, expand }} />
        <${IconButton}
          icon="close"
          label="Dismiss"
          onClick=${() => change('dismiss', row.key)}
        />
      `
    }
  </div>`;
  return html`<li
    class="inbox-row"
    data-kind=${row.kind}
    data-read=${String(row.read)}
    data-tone=${row.severity}
  >
    ${
      check ||
      html`<span class="inbox-symbol" data-tone=${row.severity}
        ><${Icon} name=${icons[row.kind] ?? 'bell'}
      /></span>`
    }
    <${RowCopy}
      ...${{ row, project, visit, expanded }}
      actions=${row.actionable ? actions : null}
    />
    ${!row.actionable && actions}
    <${History} row=${row} expanded=${expanded} visit=${visit} />
  </li>`;
};

/** @param {{row:Entry,visit:()=>void,expanded:boolean,expand:(value:boolean)=>void}} props - Row actions
 * @returns {Markup} Main destination or group controls */
const Destination = ({ row, visit, expanded, expand }) => {
  if (alertSummary(row)) {
    return html`<button
      class="small primary"
      aria-expanded=${expanded}
      onClick=${() => expand(!expanded)}
    >
      ${expanded ? 'Hide alerts' : 'View alerts'}
    </button>`;
  }
  if (row.review) {
    return html`<${ActionButton}
      opensDialog
      class="small primary"
      onClick=${() => reviewExisting([/** @type {any} */ (row.review)])}
      >Review terms<//
    >`;
  }
  return (
    row.path &&
    html`<a class="button small primary" href=${href(row.path)} onClick=${visit}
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

/** @param {{row:Entry,project?:import('./project-link.mjs').Project,change:Change,expanded:boolean,expand:(value:boolean)=>void}} props - Secondary actions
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

/** @param {{row:Entry,project?:import('./project-link.mjs').Project,visit:()=>void,expanded:boolean,actions:Markup}} props - Notification context
 * @returns {Markup} Readable title, timestamp and detail */
function RowCopy({ row, project, visit, expanded, actions }) {
  const grouped = alertSummary(row);
  const title = row.kind === 'job' ? workTitle(row.title) : row.title;
  const heading = grouped
    ? { label: grouped, content: grouped }
    : { label: textOfMarkdown(title), content: inlineMarkdown(title) };
  return html`<div class="inbox-copy">
    <span class="sr-only"
      >${row.read ? 'Read' : 'Unread'}, ${row.severity}, ${row.kind}.
    </span>
    <${Tooltip}
      content=${heading.label}
      description=${false}
      toggleOnClick=${false}
    >
      <strong class="inbox-title" tabindex="0">${heading.content}</strong>
    <//>
    <div class="inbox-meta">
      <${Time} at=${row.at} title=${new Date(row.at).toLocaleString()} />
    </div>
    ${
      !grouped &&
      html`<p data-expanded=${String(expanded)}>
        ${inlineMarkdown(row.detail, false)}${row.requestedBy ? html` · Asked by <${UserLink} personId=${row.requesterPersonId} at=${row.at} actor=${row.requestedBy} />` : null}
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
      ${actions}
    </div>
  </div>`;
}
