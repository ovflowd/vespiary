import { useEffect, useRef, useState } from 'preact/hooks';

import { groupAlerts, needsAction, plain } from '../lib/alerts.mjs';
import { useBulk } from '../lib/bulk.mjs';
import { bytes, dateTime, reviewVerdictLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { previewLink } from '../lib/job-references.mjs';
import { deniedReason, isAdmin } from '../lib/rights.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { NudgeDialog } from '../pages/orchestrator/controls.mjs';
import { CopyButton } from './buttons.mjs';
import { SearchField } from './fields.mjs';
import { FilterChips } from './filter-chips.mjs';
import { Icon } from './icons.mjs';
import { FilterBar } from './list-controls.mjs';
import { TruncatedText, workTitle } from './truncated-text.mjs';
import { Badge, Card, Time } from './ui.mjs';

/** @import {LiveEvent} from '../types.d.ts' */
/** @import {AlertGroup} from '../lib/alerts.mjs' */
/** @typedef {Map<string,string>} Names */
/** @typedef {(id:string)=>void} Wake */

/** @param {{sha:string}} props - Full revision */
const Revision = ({ sha }) =>
  sha
    ? html`<span class="alert-revision"
        ><code>${sha.slice(0, 7)}</code
        ><${CopyButton} text=${sha} compact name="Copy commit hash"
      /></span>`
    : null;

/** @param {{event:LiveEvent,names:Names}} props - Named entity */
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

/** @param {{event:LiveEvent,names:Names}} props - Round counts without report prose */
const Details = ({ event: { data }, names }) => {
  const { message, rounds, resetsAt, dialog, requested, hostTotal } =
    data.details ?? {};
  return html`${requested ? html`<p>Configured ${bytes(requested)} · Host ${bytes(hostTotal)}</p>` : null}${resetsAt ? html`<p>Resets ${dateTime(resetsAt)}</p>` : null}${dialog ? html`<p>A dialog is open.</p>` : null}${message ? html`<p>${plain(message)}</p>` : null}
  ${
    rounds?.length
      ? html`<table>
          <caption>
            Review rounds
          </caption>
          <thead>
            <tr>
              <th>Round</th>
              <th>Commit</th>
              <th>Verdict</th>
              <th>Blockers</th>
              <th>Minor</th>
            </tr>
          </thead>
          <tbody>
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
          </tbody>
        </table>`
      : null
  }`;
};

const icons = new Map([
  ['success', 'check'],
  ['info', 'info'],
]);

/** @param {{group:AlertGroup,bulk:boolean,wake:Wake}} props - Destination or owner control */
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
  let destination = '/logs?category=alerts';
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
    destination = isAdmin() ? '/queue?view=merge' : '/queue';
    label = isAdmin() ? 'Open merge queue' : 'Open queue';
  }
  return html`<a class="button small" href=${href(destination)}>${label}</a>`;
};

/** @param {AlertGroup} group - Related alerts
 * @param {boolean} bulk - Multiple changes ready to land */
const groupLabel = ({ events, title }, bulk) =>
  bulk
    ? `${new Set(events.map(e => e.data.workId ?? e.subject?.id)).size} ready to land`
    : title;

/** @param {{group:AlertGroup,names:Names,wake:Wake,check?:import("../types.d.ts").Markup}} props - A single disclosure */
const Row = ({ group, names, wake, check }) => {
  const { events, severity, ready, resolved, stale } = group;
  const [event] = events;
  const [open, toggle] = useState(false);
  const many = events.length > 1;
  const bulk = ready && many;
  const label = groupLabel(group, bulk);
  return html`<li
    class=${`alert-item ${severity}${resolved ? ' resolving' : ''}`}
  >
    <div class="alert-line">
      ${check}
      <${TruncatedText} composite text=${label}
        ><button
          class="ghost alert-toggle"
          aria-expanded=${open}
          onClick=${() => toggle(!open)}
        >
          <${Icon} name=${icons.get(severity) ?? 'alert'} /><span
            class="sr-only"
            >${severity}</span
          >
          <span class="alert-title truncate">${label}</span>
          ${many && !bulk ? html`<${Badge}>×${events.length}<//>` : null}${stale && html`<${Badge}>Stale<//>`}<${Icon}
            name=${open ? 'up' : 'down'}
          /></button
      ><//>
      ${bulk ? null : html`<${Reference} event=${event} names=${names} /><${Revision} sha=${event.data.sha} />`}
      <span class="small muted alert-time"><${Time} at=${event.at} /></span>
      <${Action} group=${group} bulk=${bulk} wake=${wake} />
    </div>
    ${
      open
        ? html`<div class="alert-details">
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
          </div>`
        : null
    }
  </li>`;
};

/** @param {{group:AlertGroup,names:Names,wake:Wake}} props - Overview preview */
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

/** What an empty list says, by filter.
 * @type {Map<string,string>} */
const empty = new Map([
  ['All', 'No alerts.'],
  ['Needs action', 'Nothing needs action.'],
]);

/** Keep a row that just ended in view while it fades.
 * @param {LiveEvent[]} events - Current feed
 * @param {AlertGroup[]} groups - The same alerts, grouped */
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
 * @returns {{wake:Wake,dialog:import('../types.d.ts').Markup}} Opener and dialog */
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
 * @param {AlertGroup} group - Repeats of one alert */
function shows(filter, group) {
  switch (filter) {
    case 'Needs action':
      return needsAction(group);
    case 'Info':
      return !group.resolved && !group.stale && !needsAction(group);
    default:
      return !group.resolved;
  }
}

/** The daemon closes the earlier repeats of an alert with it.
 * @param {AlertGroup[]} groups - Selected rows */
const idsOf = groups =>
  groups.flatMap(({ events, ready }) =>
    (ready ? events : events.slice(0, 1)).map(e => e.id)
  );

/** Checkboxes are for owners only, since dismissing is all a selection does.
 * @param {AlertGroup[]} rows - Rows shown
 * @param {(ids:number[])=>Promise<void>} [dismiss] - Closes alerts, for who may
 * @returns {{bar:import('../types.d.ts').Markup|null,check?:(group:AlertGroup)=>import('../types.d.ts').Markup}} Bar and checkbox of a row */
function useDismissal(rows, dismiss) {
  const bulk = useBulk(
    'alerts',
    dismiss ? rows : [],
    g => g.key,
    g => g.title
  );
  if (!dismiss) {
    return { bar: null };
  }
  /** Close the selected alerts. */
  const run = () => dismiss(idsOf(bulk.selected));
  return {
    bar: bulk.bar([{ label: 'Dismiss for everyone', icon: 'check', run }]),
    check: bulk.check,
  };
}

/** The card's name and how many alerts wait for somebody.
 * @param {{groups:AlertGroup[]}} props - Every alert */
const Title = ({ groups }) => {
  const waiting = groups.filter(needsAction).length;
  return html`<span>Alerts</span
    >${waiting > 0 && html`<${Badge}>${waiting}<//>`}`;
};

/** @param {{groups:AlertGroup[],filter:string,setFilter:(value:string)=>void,query:string,search:(value:string)=>void}} props - Every alert and what narrows the list */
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

/** @param {{events:LiveEvent[],names:Names,full?:boolean,dismiss?:(ids:number[])=>Promise<void>}} props - Scoped events, display names and what an owner may do */
export const Alerts = ({ events, names, full = false, dismiss }) => {
  const [filter, setFilter] = useState(full ? 'All' : 'Needs action');
  const [query, search] = useState('');
  const { wake, dialog } = useWake();
  const groups = groupAlerts(events, names, query, r => !deniedReason(r));
  const fading = useFading(events, groups);
  const history = filter === 'History';
  const visible = groups.filter(g =>
    history
      ? g.resolved
      : shows(filter, g) || (filter === 'All' && fading.has(g.events[0].id))
  );
  const { bar, check } = useDismissal(
    visible,
    full && !history ? dismiss : undefined
  );
  const list = html`<${Card}
    class=${full ? 'alerts' : 'alerts alert-preview'}
    label="Alerts"
    title=${full ? undefined : html`<${Title} groups=${groups} />`}
  >
    ${bar}${
      visible.length
        ? html`<ul class=${history ? 'alert-list history' : 'alert-list'}>
            ${full ? visible.map(group => html`<${Row} check=${check?.(group)} key=${group.key} group=${group} names=${names} wake=${wake} />`) : visible.slice(0, PREVIEWS).map(group => html`<${Preview} key=${group.key} group=${group} names=${names} wake=${wake} />`)}
          </ul>`
        : html`<p class=${full ? 'muted' : 'muted small'}>
            ${(!query && empty.get(filter)) || 'No alerts match this filter.'}
          </p>`
    }
    ${!full && html`<footer class="card-more"><a href=${href('/alerts')}>View all alerts</a></footer>`}
    ${dialog}
  <//>`;
  return full
    ? html`<div class="stack">
        <${Filters}
          groups=${groups}
          filter=${filter}
          setFilter=${setFilter}
          query=${query}
          search=${search}
        />
        ${list}
      </div>`
    : list;
};
