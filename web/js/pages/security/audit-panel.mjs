import { useState } from 'preact/hooks';

import { CliCommands } from '../../components/cli-commands.mjs';
import { DataCell } from '../../components/data-details.mjs';
import { CopyTime } from '../../components/exact-time.mjs';
import { SearchField } from '../../components/fields/search-field.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { FilteredEmpty } from '../../components/filtered-empty.mjs';
import { Icon } from '../../components/icons.mjs';
import { Entry, KeyValues } from '../../components/key-values.mjs';
import { FilterBar } from '../../components/list-controls.mjs';
import { LiveBadge } from '../../components/live-badge.mjs';
import { useOlderPages } from '../../components/paging.mjs';
import { ProjectLink } from '../../components/project-link.mjs';
import { TruncatedText } from '../../components/truncated-text.mjs';
import { Card } from '../../components/ui/card.mjs';
import { DataTable } from '../../components/ui/data-table.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Time } from '../../components/ui/time.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { actorJob } from '../../lib/actors.mjs';
import { api } from '../../lib/api.mjs';
import { kindLabel, vespiaryWorded } from '../../lib/approvals.mjs';
import { AUDIT_ACTIONS, SELF_APPROVED } from '../../lib/audit-actions.mjs';
import { DASH, dateTime, platformLabel, plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { kindInfo } from '../../lib/integration-kinds.mjs';
import { morePages } from '../../lib/paging.mjs';
import { href, jobPath, location, setQuery } from '../../lib/router.mjs';
import { settingName } from '../../lib/setting-names.mjs';
import { humanize } from '../../lib/settings-labels.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { LIVE_LIST_TOP_PX, scrollToNewest } from '../live-list-scroll.mjs';
import { words } from '../logs/references.mjs';
import { AUDIT_LIMIT, useAuditLive } from './audit-live.mjs';
import {
  actorId,
  isRequestSender,
  plainText,
  targetId,
  dataId,
  RAW_ID,
  Reference,
  referenceName,
  useNames,
} from './names.mjs';

/**
 * @typedef {{id: string; at: number; actor: string; action: string;
 * target: string | null; data: Record<string, unknown>}} AuditRow
 */

/** @import { Paging } from '../../components/paging.mjs' */
/** @import { Names } from './names.mjs' */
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
 * @param {{ entry: any, names: Names }} props - An entry of GET /audit
 * @returns {Markup} The facts
 */
const EntryFacts = ({ entry, names }) =>
  html`<${KeyValues} small=${true}>
    <${Entry} term="Actor">
      <${Reference}
        evidence
        actor
        id=${auditActorId(entry)}
        value=${entry.actor}
        via=${entry.via}
        names=${names}
      />
      ${' '}<span class="muted">via ${entry.via}</span>
    <//>
    ${
      entry.tokenId
        ? html`<${Entry} term="Token"
            ><${Reference}
              evidence
              id=${entry.tokenId}
              value=${entry.tokenId}
              names=${names}
          /><//>`
        : null
    }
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
 * What an action is called: its words, or its code for one without.
 *
 * @param {string} action - The code
 * @returns {string} e.g. `Added a person`
 */
const actionTitle = action =>
  AUDIT_ACTIONS.get(action) ?? (action.includes('.') ? words(action) : action);

/**
 * What an entry shows as its target. An id says nothing in a row, so a name
 * that was recorded beside it stands in, and the details keep the id.
 *
 * @param {any} entry - An entry of GET /audit
 * @returns {string | null} The text
 */
const shownTarget = ({ action, target, data }) => {
  const name = data?.label ?? data?.name ?? data?.title;
  if (typeof name === 'string' && (!target || isId(action, target))) {
    return name;
  }
  if (action === 'integration.terms') {
    return kindInfo(target).label;
  }
  if (action.startsWith('messaging.channel.')) {
    return platformLabel(target);
  }
  return target && action.startsWith('settings.')
    ? settingName(target)
    : target;
};

/** Actions whose target is a key of the passkey itself.
 * @param {string} action - The code
 * @param {string} target - The recorded target
 * @returns {boolean} Whether the target only identifies a record */
const isId = (action, target) =>
  action.startsWith('auth.passkey.') || RAW_ID.test(target);

/** @param {any} entry - An entry of GET /audit
 * @returns {boolean} Whether its row names a target, which a phone else leaves
 * out */
const hasTarget = entry => {
  const target = shownTarget(entry);
  return Boolean(target) && plainText(target ?? '') !== DASH;
};

/**
 * The target as its column writes it out. A target with an id shows the name
 * loaded for it, or else only its kind, so a name recorded with it is not
 * said yet.
 *
 * @param {any} entry - An entry of GET /audit
 * @returns {string | null} The text, or null when a reference stands there
 */
const writtenTarget = entry => (targetId(entry) ? null : shownTarget(entry));

/** Fields that only repeat `selfApproved`. */
const SELF = new Set(['selfDecision', 'onlyApprover']);

/**
 * What a row leaves to the details: what its other columns say already, and
 * what is not set.
 *
 * @param {any} entry - An entry of GET /audit
 * @param {string} key - A field of its data
 * @param {string} value - The field's value
 * @returns {boolean} Whether the row does not show it
 */
const saidAlready = (entry, key, value) =>
  [entry.target, entry.actor, writtenTarget(entry)].includes(value) ||
  (value === 'false' && key !== 'ok') ||
  SELF.has(key);

/** Fields whose value only a program reads, or that the Who column has. */
const CODED = /(?:Id|Hash)$|^via$/;

/**
 * What a badge of a row's data says.
 *
 * @param {any} entry - An entry of GET /audit
 * @param {Names} names - Loaded names
 * @returns {(key: string, value: string) => Markup | null | undefined} The
 * badge's text, null to leave it to the details, nothing for the field as it is
 */
const dataLabel = (entry, names) => (key, value) => {
  const id = dataId(key, value, entry.action);
  const known = [targetId(entry), auditActorId(entry)].filter(Boolean);
  if (
    saidAlready(entry, key, value) ||
    known.some(item => item === id || referenceName(item, names) === value)
  ) {
    return null;
  }
  if (key === 'kind' && vespiaryWorded(value)) {
    return kindLabel(value);
  }
  if (key === 'selfApproved') {
    return SELF_APPROVED;
  }
  if (value === 'true' && key !== 'ok') {
    return humanize(key);
  }
  const project = id && names.projects?.get(id);
  if (project) {
    return html`<${ProjectLink} project=${project} />`;
  }
  // An id or a digest says nothing in a row. The details keep it.
  return (
    referenceName(id, names) ??
    (RAW_ID.test(value) || CODED.test(key) ? null : undefined)
  );
};

/**
 * One audit entry, its data summed up in one line.
 *
 * @param {{ entry: any, names: Names }} props - An entry of GET /audit
 * @returns {Markup} The table row
 */
const AuditRow = ({ entry, names }) => {
  const principal = auditActorId(entry);
  // The link words a job itself: a bare title could read as anyone's name.
  const job = principal?.startsWith('j_');
  const action = actionTitle(entry.action);
  return html`<tr
    data-self-approved=${entry.data?.selfApproved === true ? '' : undefined}
  >
    <td data-label="When" class="small nowrap">
      <${Time} at=${entry.at} />
    </td>
    <td data-label="Who" class="small">
      <${UserLink}
        actor=${entry.actor}
        displayOnly=${isRequestSender(entry.action, entry.via)}
        via=${entry.via}
        personId=${principal?.startsWith('pe_') ? principal : null}
        name=${job ? undefined : recordedJob(entry)}
        jobHref=${job && principal ? href(jobPath(principal)) : undefined}
      />
    </td>
    <td data-label="Action">
      <${TruncatedText} text=${action}><span>${action}</span><//>
    </td>
    <td
      data-label="Target"
      data-empty=${hasTarget(entry) ? undefined : ''}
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
        summaryLabel=${dataLabel(entry, names)}
        record=${{ actor: entry.actor, target: entry.target, action: entry.action, via: entry.via, at: entry.at }}
        data=${entry.data}
        title=${action}
        name=${`Details of ${action}, ${dateTime(entry.at)}`}
        facts=${html`<${EntryFacts} entry=${entry} names=${names} />`}
      />
    </td>
  </tr>`;
};

const FIELDS = ['search', 'action', 'since', 'until'];

/** Every action once, in words, as the table names it. */
const ACTIONS = [
  { value: '', label: 'Any' },
  ...[...new Set(AUDIT_ACTIONS.values())]
    .toSorted()
    .map(value => ({ value, label: value })),
];

/**
 * The choices of the Action filter. A link can hold other words than the
 * table's, which then stand among them, so the field shows what applies.
 *
 * @param {string} applied - The applied action, as the field shows it
 * @returns {{ value: string, label: string }[]} The options
 */
const actionsWith = applied =>
  ACTIONS.some(({ value }) => value === applied)
    ? ACTIONS
    : [...ACTIONS, { value: applied, label: applied }];

/** @param {string} name - The filter
 * @returns {(value:string)=>void} Its change handler */
const set = name => value => setQuery({ [name]: value || null });

/** Clears the audit filters and keeps the current security tab.
 * @returns {void} No value
 */
const resetAuditFilters = () =>
  setQuery(Object.fromEntries(FIELDS.map(name => [name, null])));

/**
 * The filters of the page's query, each applied as it changes.
 *
 * @param {{filters:Record<string,string>}} props - URL filters
 * @returns {Markup} The filter row
 */
const AuditFilters = ({ filters }) => {
  const { search, action, since, until } = filters;
  const applied = actionTitle(action);

  return html`<${FilterBar}
    label="Audit log filters"
    active=${[action, since, until].filter(Boolean).length}
  >
    <${SearchField}
      label="Search"
      value=${search}
      onChange=${set('search')}
      placeholder="Who, action, target or token id"
      maxLength=${200}
    />
    <${SelectField}
      label="Action"
      value=${applied}
      onChange=${set('action')}
      options=${actionsWith(applied)}
    />
    <${TextField}
      label="From (UTC)"
      type="date"
      value=${since}
      onInput=${set('since')}
    />
    <${TextField}
      label="Through (UTC)"
      type="date"
      value=${until}
      onInput=${set('until')}
    />
    ${
      Object.values(filters).some(Boolean) &&
      html`<button type="button" onClick=${resetAuditFilters}>
        <${Icon} name="close" />Reset filters
      </button>`
    }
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
    FIELDS.map(name => [name, query.get(name) ?? ''])
  );
  const key = new URLSearchParams(
    Object.entries(filters).filter(([, value]) => value)
  ).toString();
  return html`<div class="stack">
    <${AuditFilters} filters=${filters} />
    <${AuditHistory}
      key=${[key, revision].join(':')}
      query=${key}
      restart=${() => {
        scrollToNewest();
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
   * Reads a page using the last visible id: the matching records and cursor.
   * @param {string} before - Cursor, empty initially
   * @param {AbortSignal} signal - Request lifetime
   * @returns {Promise<{items: AuditRow[]; next: string | null}>} Audit rows and
   * their next cursor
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
    : html`<${Card}>
        ${key ? html`<${FilteredEmpty} title="No matching audit entries" onReset=${resetAuditFilters} />` : html`<${Empty} title="No audit entries yet" />`}
      <//>`;
  return html`<div class="stack">
    <div class="row between">
      <${LiveBadge}
        state=${live.open ? 'open' : 'connecting'}
        paused=${live.paused}
        toggle=${() => {
          if (live.paused && !older && window.scrollY <= LIVE_LIST_TOP_PX) {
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
 * @param {{entries:any[],busy?:boolean, paging?:Paging}} props - Records and labels
 * @returns {Markup} The table
 */
export const AuditTable = ({ entries, busy, paging }) => {
  const names = useNames(
    entries.flatMap(entry => [
      auditActorId(entry),
      targetId(entry),
      entry.tokenId ?? null,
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
