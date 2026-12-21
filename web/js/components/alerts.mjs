import { useEffect, useRef, useState } from 'preact/hooks';

import { groupAlerts, plain } from '../lib/alerts.mjs';
import { useBulk } from '../lib/bulk.mjs';
import { bytes, dateTime, reviewVerdictLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { previewLink } from '../lib/job-references.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { NudgeDialog } from '../pages/orchestrator/controls.mjs';
import { CopyButton } from './buttons.mjs';
import { FilterChips } from './filter-chips.mjs';
import { Icon } from './icons.mjs';
import { TruncatedText, workTitle } from './truncated-text.mjs';
import { Badge, Card, Time } from './ui.mjs';

/** @import {LiveEvent} from '../types.d.ts' */
/** @import {AlertGroup} from '../lib/alerts.mjs' */
/** @typedef {Map<string,string>} Names */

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
  const label = plain(
    names.get(id) || data.subjectTitle || data.provider || kind
  );
  if (kind === 'job') {
    return previewLink(
      id,
      html`<a class="alert-ref" href=${href(jobPath(id))}
        ><${Badge}>${data.status ? 'Work' : 'Job'}<//><span>${label}</span></a
      >`
    );
  }
  return html`<span class="alert-ref"><span>${label}</span></span>`;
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

/** @param {{group:AlertGroup,bulk:boolean}} props - Destination or owner control */
const Action = ({ group, bulk }) => {
  const [wake, setWake] = useState(false);
  const {
    action,
    resolved,
    events: [event],
  } = group;
  if (resolved) {
    return html`<${Badge}>Resolved<//>`;
  }
  if (!action) {
    return null;
  }
  if (action === 'Wake') {
    if (!isAdmin()) {
      return null;
    }
    return html`<button class="small" onClick=${() => setWake(true)}>
        Wake
      </button>
      <${NudgeDialog}
        open=${wake}
        id=${event.data.orchestratorId ?? 'main'}
        onClose=${() => setWake(false)}
      />`;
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

/** @param {{group:AlertGroup,names:Names,check?:import("../types.d.ts").Markup}} props - A single disclosure */
const Row = ({ group, names, check }) => {
  const { events, severity, ready, resolved } = group;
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
          ${many && !bulk ? html`<${Badge}>×${events.length}<//>` : null}<span
            aria-hidden="true"
            >${open ? '▴' : '▾'}</span
          >
        </button><//
      >
      ${bulk ? null : html`<${Reference} event=${event} names=${names} /><${Revision} sha=${event.data.sha} />`}
      <span class="small muted alert-time"><${Time} at=${event.at} /></span>
      <${Action} group=${group} bulk=${bulk} />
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

/** @param {{group:AlertGroup,names:Names}} props - Overview preview */
const Preview = ({ group, names }) => {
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
    ${job && html`<a href=${href(jobPath(job))} aria-label=${subject ? `${kind}: ${subject}` : undefined}><${Badge}>${kind}<//></a>`}
    <span class="muted"><${Time} at=${event.at} /></span>
    <${Action} group=${group} bulk=${bulk} />
  </li>`;
};

/** @param {{events:LiveEvent[],names:Names,full?:boolean}} props - Scoped events and display names */
export const Alerts = ({ events, names, full = false }) => {
  const [filter, setFilter] = useState('All');
  const [query, search] = useState('');
  const groups = groupAlerts(events, names, query);
  const active = groups.filter(g => !g.resolved);
  const previous = useRef(new Set());
  const [fading, fade] = useState(/** @type {Set<number>} */ (new Set()));
  useEffect(() => {
    const ids = groups
      .filter(g => g.resolved && previous.current.has(g.events[0].id))
      .map(g => g.events[0].id);
    previous.current = new Set(active.map(g => g.events[0].id));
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
  const visible = groups.filter(g =>
    filter === 'History'
      ? g.resolved
      : (!g.resolved || fading.has(g.events[0].id)) &&
        (filter === 'All' || Boolean(g.action) === (filter === 'Needs action'))
  );
  const bulk = useBulk(
    'alerts',
    visible,
    g => g.key,
    g => g.title
  );
  return html`<${Card}
    class=${full ? 'alerts' : 'alerts alert-preview'}
    title=${html`<span>Alerts</span><${Badge}>${active.length}<//>`}
    actions=${full && html`<${FilterChips} label="Filter alerts" chips=${['All', 'Needs action', 'Info', 'History'].map(value => ({ value, label: value }))} value=${filter} onChange=${setFilter} />`}
  >
    ${full ? html`<label>Search alerts<input type="search" value=${query} onInput=${(/** @type {any} */ e) => search(e.currentTarget.value)} /></label>` : null}
    ${full && bulk.bar()}${
      visible.length
        ? html`<ul
            class=${filter === 'History' ? 'alert-list history' : 'alert-list'}
          >
            ${full ? visible.map(group => html`<${Row} check=${bulk.check(group)} key=${group.key} group=${group} names=${names} />`) : visible.slice(0, 5).map(group => html`<${Preview} key=${group.key} group=${group} names=${names} />`)}
          </ul>`
        : html`<p class="muted">
            No alerts${filter === 'All' && !query ? '' : ' match this filter'}.
          </p>`
    }
    ${full ? null : html`<footer class="small"><a href=${href('/alerts')}>View all ${active.length}</a></footer>`}
  <//>`;
};
