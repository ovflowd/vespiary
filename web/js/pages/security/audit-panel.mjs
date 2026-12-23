import { useState } from 'preact/hooks';

import { CliCommands } from '../../components/cli-commands.mjs';
import { DataCell } from '../../components/data-details.mjs';
import { CopyTime } from '../../components/exact-time.mjs';
import { TextField } from '../../components/fields.mjs';
import { Icon } from '../../components/icons.mjs';
import { Entry, KeyValues } from '../../components/key-values.mjs';
import { FilterBar } from '../../components/list-controls.mjs';
import { LiveBadge } from '../../components/live-badge.mjs';
import { useOlderPages } from '../../components/paging.mjs';
import { ProjectLink } from '../../components/project-link.mjs';
import { TruncatedText } from '../../components/truncated-text.mjs';
import {
  Card,
  DataTable,
  Empty,
  ErrorNotice,
  Time,
} from '../../components/ui.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { actorJob } from '../../lib/actors.mjs';
import { api } from '../../lib/api.mjs';
import { dateTime, plural } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { morePages } from '../../lib/paging.mjs';
import { href, jobPath, location, setQuery } from '../../lib/router.mjs';
import { words } from '../logs/references.mjs';
import { AUDIT_LIMIT, useAuditLive } from './audit-live.mjs';
import {
  actorId,
  isRequestSender,
  targetId,
  dataId,
  RAW_ID,
  Reference,
  referenceName,
  useNames,
} from './names.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Keep recorded actors separate from people named in the action's data.
 * @param {any} entry - Audit row
 * @returns {string|null} Stable identity, if recorded
 */
const auditActorId = entry =>
  isRequestSender(entry.action, entry.via)
    ? null
    : actorId(entry.actor, entry.action, entry.actorPersonId);

/**
 * What the details of an entry say before its data: who did it, through
 * which surface, when, and to what.
 *
 * @param {{ entry: any, names: import('./names.mjs').Names }} props - An entry of GET /audit
 * @returns {Markup} The facts
 */
const EntryFacts = ({ entry, names }) =>
  html`<${KeyValues} small=${true}>
    <${Entry} term="Actor">
      <${Reference}
        evidence
        id=${auditActorId(entry)}
        value=${entry.actor}
        via=${entry.via}
        names=${names}
      />
      ${' '}<span class="muted">via ${entry.via}</span>
    <//>
    <${Entry} term="Action"><code>${entry.action}</code><//>
    <${Entry} term="When"
      ><span class="time-line"
        >${dateTime(entry.at)} <${CopyTime} at=${entry.at} /></span
    ><//>
    <${Entry} term="Target"
      ><${Reference}
        evidence
        id=${targetId(entry)}
        value=${entry.target}
        names=${names}
    /><//>
  <//>`;

/**
 * A token's label proves no job here, so it stays as it was recorded.
 *
 * @param {any} entry - An entry of GET /audit
 * @returns {string | undefined} The job id in the label
 */
const recordedJob = ({ actor }) => actorJob(actor) ?? undefined;

/**
 * A passkey's own id says nothing in a row. The details keep it.
 *
 * @param {any} entry - An entry of GET /audit
 * @returns {string | null} What to show as its target
 */
const shownTarget = ({ action, target, data }) =>
  (action.startsWith('auth.passkey.') && data?.label) || target;

/**
 * One audit entry, its data summed up in one line.
 *
 * @param {{ entry: any, names: import('./names.mjs').Names }} props - An entry of GET /audit
 * @returns {Markup} The table row
 */
const AuditRow = ({ entry, names }) => {
  const principal = auditActorId(entry);
  const job = principal?.startsWith('j_');
  const action = words(entry.action);
  return html`<tr>
    <td data-label="When" class="small nowrap">
      <${Time} at=${entry.at} />
    </td>
    <td data-label="Who" class="small">
      <${UserLink}
        actor=${entry.actor}
        displayOnly=${isRequestSender(entry.action, entry.via)}
        via=${entry.via}
        personId=${principal?.startsWith('pe_') ? principal : null}
        name=${job ? referenceName(principal, names) : recordedJob(entry)}
        jobHref=${job && principal ? href(jobPath(principal)) : undefined}
      />
    </td>
    <td data-label="Action">
      <${TruncatedText} text=${action}><span>${action}</span><//>
    </td>
    <td
      data-label="Target"
      data-empty=${entry.target ? undefined : ''}
      class="small"
    >
      <${Reference}
        id=${targetId(entry)}
        value=${shownTarget(entry)}
        names=${names}
      />
    </td>
    <td data-label="Data" class="small">
      <${DataCell}
        summaryLabel=${(
          /** @type {string} */ key,
          /** @type {string} */ value
        ) => {
          const id = dataId(key, value, entry.action);
          const project = id && names.projects?.get(id);
          if (project) {
            return html`<${ProjectLink} project=${project} />`;
          }
          // An id says nothing in a row. The details keep it.
          return (
            referenceName(id, names) ?? (RAW_ID.test(value) ? null : undefined)
          );
        }}
        record=${{ actor: entry.actor, target: entry.target, action: entry.action, via: entry.via, at: entry.at }}
        data=${entry.data}
        title=${action}
        name=${`Details of ${action}, ${dateTime(entry.at)}`}
        facts=${html`<${EntryFacts} entry=${entry} names=${names} />`}
      />
    </td>
  </tr>`;
};

const FIELDS = [
  {
    name: 'search',
    label: 'Search',
    type: 'search',
    placeholder: 'Actor, action or target',
  },
  { name: 'action', label: 'Action', type: 'text', placeholder: 'Job cancel' },
  {
    name: 'actor',
    label: 'Actor',
    type: 'text',
    placeholder: 'passkey:laptop',
  },
  { name: 'since', label: 'From (UTC)', type: 'date' },
  { name: 'until', label: 'Through (UTC)', type: 'date' },
];

/**
 * Edits a draft until the whole date range and filters are submitted.
 * @param {{filters:Record<string,string>}} props - URL filters
 * @returns {Markup} The filter form
 */
const AuditFilters = ({ filters }) => {
  const [draft, setDraft] = useState(filters);
  /** Apply trimmed values together so one submission starts one new list. */
  const apply = () =>
    setQuery(
      Object.fromEntries(
        Object.entries(draft).map(([field, value]) => [field, value.trim()])
      )
    );
  return html`<${FilterBar}
    label="Audit log filters"
    active=${Object.entries(filters).filter(([name, value]) => name !== 'search' && value).length}
    onSubmit=${apply}
  >
    ${FIELDS.map(({ name, label, type, placeholder }) => html`<${TextField} label=${label} type=${type} placeholder=${placeholder} value=${draft[name]} onInput=${(/** @type {string} */ text) => setDraft({ ...draft, [name]: text })} />`)}
    <button type="submit" class="primary">
      <${Icon} name="filter" />Filter
    </button>
    ${Object.values(filters).some(Boolean) ? html`<button type="button" onClick=${() => setQuery(Object.fromEntries(FIELDS.map(({ name }) => [name, null])))}><${Icon} name="close" />Clear</button>` : null}
  <//>`;
};

/**
 * The audit trail of administrative changes.
 * @returns {Markup} The panel
 */
export const AuditPanel = () => {
  const [revision, reset] = useState(0);
  const { query } = location.value;
  const filters = Object.fromEntries(
    FIELDS.map(({ name }) => [name, query.get(name) ?? ''])
  );
  const key = new URLSearchParams(
    Object.entries(filters).filter(([, value]) => value)
  ).toString();
  return html`<div class="stack">
    <${AuditFilters} key=${key} filters=${filters} />
    <${AuditHistory}
      key=${[key, revision].join(':')}
      query=${key}
      restart=${() => {
        window.scrollTo({ top: 0 });
        reset(revision + 1);
      }}
    />
  </div>`;
};

/**
 * A fresh snapshot and cursor for each applied query or explicit reload.
 * @param {{query:string,restart:()=>void}} props - Applied filters and reset
 * @returns {Markup} Audit records and controls
 */
const AuditHistory = ({ query: key, restart }) => {
  /**
   * Reads a page using the last visible id.
   * @param {string} before - Cursor, empty initially
   * @param {AbortSignal} signal - Request lifetime
   * @returns The matching records and cursor
   */
  const read = async (before, signal) => {
    const params = new URLSearchParams(key);
    params.set('limit', String(AUDIT_LIMIT));
    if (before) {
      params.set('before', before);
    }
    const { entries, next } = await api.get(`/audit?${params}`, { signal });
    return { items: entries, next };
  };
  const audit = useResource(signal => read('', signal), [key]);
  const live = useAuditLive(key, audit.data);
  const { items, paging, hasOlder } = useOlderPages(key, live.head, read);
  const older = hasOlder || paging.busy;
  live.older.current = older;
  const waiting = older
    ? 'New entries: reload'
    : plural(live.count, 'new entry', 'new entries');
  const empty = audit.error
    ? null
    : html`<${Card}
        ><${Empty}
          title=${key ? 'No matching audit entries' : 'No audit entries yet'}
      /><//>`;
  return html`<div class="stack">
    <div class="row between">
      <${LiveBadge}
        state=${live.open ? 'open' : 'connecting'}
        paused=${live.paused}
        toggle=${() => {
          if (live.paused && !older && window.scrollY <= 120) {
            live.reveal();
          } else {
            live.setPaused(!live.paused);
          }
        }}
      />
      <${CliCommands} commands=${['vespiary audit --limit 200']} />
    </div>
    ${live.count ? html`<button type="button" class="small logs-new" onClick=${older ? restart : live.reveal}><${Icon} name="up" />${waiting}</button>` : null}
    <${ErrorNotice} error=${audit.error} retry=${audit.reload} />
    ${audit.loading || items.length ? html`<${AuditTable} entries=${items} busy=${audit.loading} paging=${!audit.loading && morePages({ items, paging }, AUDIT_LIMIT) ? paging : null} />` : empty}
  </div>`;
};

/**
 * The audit records with their available display names.
 *
 * @param {{entries:any[],busy?:boolean, paging?:import('../../components/paging.mjs').Paging}} props - Records and labels
 * @returns {Markup} The table
 */
export const AuditTable = ({ entries, busy, paging }) => {
  const names = useNames(
    entries.flatMap(entry => [
      auditActorId(entry),
      targetId(entry),
      ...Object.entries(entry.data ?? {}).map(([key, value]) =>
        dataId(key, value, entry.action)
      ),
    ])
  );
  return html`<${DataTable}
    busy=${busy}
    paging=${paging}
    detail
    class="card flush table-wrap people-table audit-list"
    caption="Audit log"
    columns=${['When', 'Who', 'Action', 'Target', 'Data']}
  >
    ${entries.map(entry => html`<${AuditRow} key=${entry.id} entry=${entry} names=${names} />`)}
  <//>`;
};
