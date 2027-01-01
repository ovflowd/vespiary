import { useEffect, useRef, useState } from 'preact/hooks';

import { groupAlerts, needsAction, plain } from '../lib/alerts.mjs';
import { bytes, dateTime, reviewVerdictLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { previewLink } from '../lib/job-references.mjs';
import { may, QUEUE_OPERATORS } from '../lib/rights.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { emptyAlerts } from './alert-empty.mjs';
import { mayAct, useDismissal } from './alert-selection.mjs';
import { CopyButton } from './buttons/copy-button.mjs';
import { SearchField } from './fields/search-field.mjs';
import { FilterChips } from './filter-chips.mjs';
import { Icon } from './icons.mjs';
import { FilterBar } from './list-controls.mjs';
import { NudgeDialog } from './nudge-dialog.mjs';
import { ActionsCell } from './row-actions.mjs';
import { TruncatedText, workTitle } from './truncated-text.mjs';
import { Badge, severityTone } from './ui/badge.mjs';
import { Card } from './ui/card.mjs';
import { ACTIONS_COLUMN, DataTable, SELECT_COLUMN } from './ui/data-table.mjs';
import { Time } from './ui/time.mjs';

/** @import { LiveEvent, Markup } from '../types.d.ts' */
/** @import {AlertGroup} from '../lib/alerts.mjs' */
/** @typedef {Map<string,string>} Names */
/** @typedef {(id:string)=>void} Wake */

/**
 * @param {{sha:string}} props - Full revision
 * @returns {Markup} Markup for the copy button, or no content when hidden.
 */
const Revision = ({ sha }) =>
  sha &&
  html`<span class="alert-revision"
    ><code>${sha.slice(0, 7)}</code
    ><${CopyButton} text=${sha} compact name="Copy commit hash"
  /></span>`;

/**
 * @param {{event:LiveEvent,names:Names}} props - Named entity
 * @returns {Markup} Markup for the alert ref, or no content when hidden.
 */
const Reference = ({ event: { subject, data }, names }) => {
  if (!subject) {
    return null;
  }
  const { kind, id } = subject;
  const label = plain(names.get(id) || data.subjectTitle || data.provider);
  if (kind === 'job') {
    return previewLink(
      id,
      html`<a class="alert-ref" href=${href(jobPath(id))}
        ><${Badge}>${data.status ? 'Work' : 'Job'}<//
        >${label && html`<span>${label}</span>`}</a
      >`
    );
  }
  return (
    label &&
    html`<span class="alert-ref small muted"><span>${label}</span></span>`
  );
};

/**
 * @param {{event:LiveEvent,names:Names}} props - Round counts without report prose
 * @returns {Markup} Markup for the revision, or no content when hidden.
 */
const Details = ({ event: { data }, names }) => {
  const { message, rounds, resetsAt, dialog, requested, hostTotal } =
    data.details ?? {};
  return html`${requested ? html`<p>Configured ${bytes(requested)} · Host ${bytes(hostTotal)}</p>` : null}${resetsAt ? html`<p>Resets ${dateTime(resetsAt)}</p>` : null}${dialog ? html`<p>A dialog is open.</p>` : null}${message ? html`<p>${plain(message)}</p>` : null}
  ${
    rounds?.length
      ? html`<${DataTable}
          caption="Review rounds"
          columns=${['Round', 'Commit', 'Verdict', 'Blockers', 'Minor']}
        >
          ${rounds.map(
            (/** @type {any} */ r, /** @type {number} */ i) =>
              html`<tr>
                <td>
                  <a href=${href(jobPath(r.reviewId))}
                    >${i + 1} ${plain(names.get(r.reviewId))}</a
                  >
                </td>
                <td><${Revision} sha=${r.head} /></td>
                <td>${reviewVerdictLabel(r.verdict)}</td>
                <td>${r.blockers}</td>
                <td>${r.minors}</td>
              </tr>`
          )}
        <//>`
      : null
  }`;
};

const icons = new Map([
  ['success', 'check'],
  ['info', 'info'],
]);

/**
 * @param {{group:AlertGroup,bulk:boolean,wake:Wake}} props - Destination or owner control
 * @returns {Markup} Markup for the small, or no content when hidden.
 */
const Action = ({ group, bulk, wake }) => {
  const {
    action,
    resolved,
    events: [event],
  } = group;
  if (resolved) {
    const reason = plain(event.data.resolution) || 'Resolved';
    return html`<span class="small muted">${reason}</span>`;
  }
  if (!action) {
    return null;
  }
  if (action === 'Wake') {
    return html`<button
      class="small"
      onClick=${() => wake(event.data.orchestratorId ?? 'main')}
    >
      Wake
    </button>`;
  }
  let destination = event.data.page ?? '/logs?category=alerts';
  let label = action;
  if (event.subject?.kind === 'job') {
    destination = jobPath(event.data.workId ?? event.subject.id);
  }
  if (action === 'Open usage') {
    destination = '/usage';
  }
  if (action === 'Decide') {
    destination = event.data.approvalId
      ? `/approvals?ref=${encodeURIComponent(event.data.approvalId)}`
      : '/approvals';
  }
  if (bulk) {
    destination = may(QUEUE_OPERATORS) ? '/queue?view=merge' : '/queue';
    label = destination === '/queue' ? 'Open queue' : 'Open merge queue';
  }
  return html`<a class="button small" href=${href(destination)}>${label}</a>`;
};

/** @param {AlertGroup} group - Related alerts
 * @param {boolean} bulk - Multiple changes ready to land
 * @returns {string} The accessible label for the number of landable changes.
 */
const groupLabel = ({ events, title }, bulk) =>
  bulk
    ? `${new Set(events.map(e => e.data.workId ?? e.subject?.id)).size} ready to land`
    : title;

/**
 * @param {{group:AlertGroup,names:Names,wake:Wake,active:boolean,check?:Markup}} props - A single disclosure
 * @returns {Markup} Markup for the truncated text, or no content when hidden.
 */
const Row = ({ group, names, wake, active, check }) => {
  const { events, severity, ready, resolved, stale } = group;
  const [event] = events;
  const [open, toggle] = useState(false);
  const many = events.length > 1;
  const bulk = ready && many;
  const label = groupLabel(group, bulk);
  return html`<tr class=${resolved ? 'alert-row resolving' : 'alert-row'}>
      ${active && html`<td class="select-cell">${check}</td>`}
      <td class="alert-severity">
        <${Badge}
          icon=${icons.get(severity) ?? 'alert'}
          tone=${severityTone(severity)}
          >${severity}<//
        >
      </td>
      <td class="alert-summary">
        <div class="alert-line">
          <${TruncatedText} composite text=${label}
            ><button
              class="ghost alert-toggle"
              aria-expanded=${open}
              onClick=${() => toggle(!open)}
            >
              <span class="alert-title truncate">${label}</span>
              ${many && !bulk ? html`<${Badge}>×${events.length}<//>` : null}${stale && html`<${Badge}>Stale<//>`}<${Icon}
                name=${open ? 'up' : 'down'}
              /></button
          ><//>
          ${bulk ? null : html`<${Reference} event=${event} names=${names} /><${Revision} sha=${event.data.sha} />`}
        </div>
      </td>
      <td class="alert-time small muted"><${Time} at=${event.at} /></td>
      <${ActionsCell}>
        <${Action} group=${group} bulk=${bulk} wake=${wake} />
      <//>
    </tr>
    ${
      open
        ? html`<tr class="alert-detail-row">
            <td colspan=${active ? 5 : 4}>
              <div class="alert-details">
                ${events.map(
                  e =>
                    html`<div>
                      <div class="alert-occurrence">
                        ${bulk ? html`<${Reference} event=${e} names=${names} /><${Revision} sha=${e.data.sha} />` : plain(e.data.alertTitle ?? e.data.text)}
                        <span class="small muted">${dateTime(e.at)}</span>
                      </div>
                      <${Details} event=${e} names=${names} />
                    </div>`
                )}
              </div>
            </td>
          </tr>`
        : null
    }`;
};

/**
 * @param {{group:AlertGroup,names:Names,wake:Wake}} props - Overview preview
 * @returns {Markup} Markup for the sr only.
 */
const Preview = ({ group, names, wake }) => {
  const { events, severity, ready } = group;
  const [event] = events;
  const bulk = ready && events.length > 1;
  const job = !bulk && event.subject?.kind === 'job' ? event.subject.id : null;
  const label = groupLabel(group, bulk);
  const kind = event.data.status ? 'Work' : 'Job';
  const subject =
    job && workTitle(plain(names.get(job) || event.data.subjectTitle));
  return html`<li class=${`alert-item ${severity}`}>
    <${Icon} name=${icons.get(severity) ?? 'alert'} />
    <span class="sr-only">${severity}</span>
    <${TruncatedText} text=${label} detail=${subject || undefined}
      ><a href=${href('/alerts')}>${label}</a><//
    >
    <span class="alert-meta small muted"
      >${job && html`<a class="truncate" href=${href(jobPath(job))}>${subject || kind}</a> · `}<${Time}
        at=${event.at}
        compact
    /></span>
    <${Action} group=${group} bulk=${bulk} wake=${wake} />
  </li>`;
};

/** How many alerts the Overview shows. */
const PREVIEWS = 5;

/** Keep a row that just ended in view while it fades.
 * @param {LiveEvent[]} events - Current feed
 * @param {AlertGroup[]} groups - The same alerts, grouped
 * @returns {Set<number>} Keep a row that just ended in view while it fades.
 */
function useFading(events, groups) {
  const previous = useRef(new Set());
  const [fading, fade] = useState(/** @type {Set<number>} */ (new Set()));
  useEffect(() => {
    const ids = groups
      .filter(g => g.resolved && previous.current.has(g.events[0].id))
      .map(g => g.events[0].id);
    previous.current = new Set(
      groups.filter(g => !g.resolved).map(g => g.events[0].id)
    );
    if (ids.length) {
      fade(new Set(ids));
    }
  }, [events]);
  useEffect(() => {
    if (!fading.size) {
      return;
    }
    const timer = setTimeout(() => fade(new Set()), 1800);
    return () => clearTimeout(timer);
  }, [fading]);
  return fading;
}

/** The dialog outlives its row, which can go while someone is still typing.
 * @returns {{wake:Wake,dialog:Markup}} Opener and dialog */
function useWake() {
  const [state, set] = useState({ id: 'main', open: false });
  /** @type {Wake} */
  const wake = id => set({ id, open: true });
  return {
    wake,
    dialog: html`<${NudgeDialog}
      key=${state.id}
      ...${state}
      onClose=${() => set({ ...state, open: false })}
    />`,
  };
}

/** @param {string} filter - Selected chip
 * @param {AlertGroup} group - Repeats of one alert
 * @param {Set<number>} fading - Recently resolved rows
 * @returns {boolean} Whether the check passes for recently resolved rows.
 */
function shows(filter, group, fading) {
  switch (filter) {
    case 'History':
      return group.resolved;
    case 'Needs action':
      return needsAction(group);
    case 'Info':
      return !group.resolved && !group.stale && !needsAction(group);
    default:
      return !group.resolved || fading.has(group.events[0].id);
  }
}

/** The card's name and how many alerts wait for somebody.
 * @param {{groups:AlertGroup[]}} props - Every alert
 * @returns {Markup} Markup for the title.
 */
const Title = ({ groups }) => {
  const waiting = groups.filter(needsAction).length;
  return html`<span>Alerts</span
    >${waiting > 0 && html`<${Badge}>${waiting}<//>`}`;
};

/**
 * @param {{groups:AlertGroup[],filter:string,setFilter:(value:string)=>void,query:string,search:(value:string)=>void}} props - Every alert and what narrows the list
 * @returns {Markup} Markup for “Filter alerts”.
 */
const Filters = ({ groups, filter, setFilter, query, search }) => {
  const waiting = groups.filter(needsAction).length;
  return html`<${FilterChips}
      label="Filter alerts"
      chips=${['All', 'Needs action', 'Info', 'History'].map(value => ({
        value,
        label: value,
        detail:
          value === 'Needs action' &&
          waiting > 0 &&
          html`<span class="chip-count">${waiting}</span>`,
      }))}
      value=${filter}
      onChange=${setFilter}
    />
    <${FilterBar} label="Alert search">
      <${SearchField}
        label="Search"
        value=${query}
        onChange=${search}
        placeholder="Alert, node or job"
      />
    <//>`;
};

/**
 * @param {{events:LiveEvent[],names:Names,full?:boolean,historyFooter?:Markup,dismiss?:(ids:number[])=>Promise<void>}} props - Scoped events, display names and what an owner may do
 * @returns {Markup} Markup for the filters.
 */
export const Alerts = ({
  events,
  names,
  full = false,
  dismiss,
  historyFooter,
}) => {
  const [filter, setFilter] = useState(full ? 'All' : 'Needs action');
  const [query, search] = useState('');
  const { wake, dialog } = useWake();
  const groups = groupAlerts(events, names, query, mayAct);
  const fading = useFading(events, groups);
  const history = filter === 'History';
  const visible = groups.filter(g => shows(filter, g, fading));
  const { active, bar, check, clear } = useDismissal(
    visible.filter(g => !g.resolved),
    full ? dismiss : undefined
  );
  /** Restores the default alerts view. */
  const reset = () => {
    clear();
    search('');
    setFilter('All');
  };
  const list = html`<${Card}
    class=${full ? 'alerts' : 'alerts alert-preview'}
    label="Alerts"
    title=${full ? undefined : html`<${Title} groups=${groups} />`}
  >
    ${
      visible.length > 0 &&
      html`<${Rows}
        ...${{ visible, full, history, active, check, names, wake }}
      />`
    }${!visible.length && emptyAlerts(filter, query, full ? reset : undefined)}
    ${!full && html`<footer class="card-more"><a href=${href('/alerts')}>View all alerts</a></footer>`}
    ${history && historyFooter} ${dialog}
  <//>`;
  return full
    ? html`<div class="stack">
        <${Filters}
          groups=${groups}
          filter=${filter}
          setFilter=${(/** @type {string} */ value) => {
            clear();
            setFilter(value);
          }}
          query=${query}
          search=${(/** @type {string} */ value) => {
            clear();
            search(value);
          }}
        />
        ${bar} ${list}
      </div>`
    : list;
};

/** @param {{visible:AlertGroup[],full:boolean,history:boolean,active:boolean,check:(group:AlertGroup)=>Markup,names:Names,wake:Wake}} props - Filtered alerts
 * @returns {Markup} Alerts table or short overview */
function Rows({ visible, full, history, active, check, names, wake }) {
  return full
    ? html`<${DataTable}
        class=${history ? 'table-wrap alert-table history' : 'table-wrap alert-table'}
        caption="Alerts"
        columns=${[active ? SELECT_COLUMN : null, { label: 'Severity', class: 'alert-severity' }, 'Alert', { label: 'When', class: 'alert-time' }, ACTIONS_COLUMN]}
      >
        ${visible.map(group => html`<${Row} active=${active} check=${check(group)} key=${group.key} group=${group} names=${names} wake=${wake} />`)}
      <//>`
    : html`<ul class="alert-list">
        ${visible.slice(0, PREVIEWS).map(group => html`<${Preview} key=${group.key} group=${group} names=${names} wake=${wake} />`)}
      </ul>`;
}
