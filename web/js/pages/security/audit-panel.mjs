import { useState } from 'preact/hooks';

import { DataCell } from '../../components/data-details.mjs';
import { TextField } from '../../components/fields.mjs';
import { Icon } from '../../components/icons.mjs';
import { Entry, KeyValues } from '../../components/key-values.mjs';
import { FilterBar } from '../../components/list-controls.mjs';
import {
  Card,
  DataTable,
  Empty,
  ErrorNotice,
  Loaded,
  Time,
} from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { dateTime } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { actorId, targetId, dataId, Reference, useNames } from './names.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** Most audit entries shown at once. */
const AUDIT_LIMIT = '200';

/**
 * What the details of an entry say before its data: who did it, through
 * which surface, when, and to what.
 *
 * @param {{ entry: any, names: Map<string,string> }} props - An entry of GET /audit
 * @returns {Markup} The facts
 */
const EntryFacts = ({ entry, names }) =>
  html`<${KeyValues} small=${true}>
    <${Entry} term="Actor">
      <${Reference}
        id=${actorId(entry.actor)}
        value=${entry.actor}
        names=${names}
      />
      <span class="muted">via ${entry.via}</span>
    <//>
    <${Entry} term="When">${dateTime(entry.at)} (<${Time} at=${entry.at} />)<//>
    <${Entry} term="Target"
      ><${Reference} id=${targetId(entry)} value=${entry.target} names=${names}
    /><//>
  <//>`;

/**
 * One audit entry, its data summed up in one line.
 *
 * @param {{ entry: any, names: Map<string,string> }} props - An entry of GET /audit
 * @returns {Markup} The table row
 */
const AuditRow = ({ entry, names }) =>
  html`<tr>
    <td data-label="When" class="small nowrap" title=${dateTime(entry.at)}>
      <${Time} at=${entry.at} />
    </td>
    <td data-label="Who" class="small">
      <${Reference}
        id=${actorId(entry.actor)}
        value=${entry.actor}
        names=${names}
      />
      <div class="muted">${entry.via}</div>
    </td>
    <td data-label="Action">
      <code class="truncate" title=${entry.action}>${entry.action}</code>
    </td>
    <td data-label="Target" class="small">
      <${Reference}
        id=${targetId(entry)}
        value=${entry.target}
        names=${names}
      />
    </td>
    <td data-label="Data" class="small">
      <${DataCell}
        summaryLabel=${(/** @type {string} */ key, /** @type {string} */ value) => names.get(dataId(key, value) ?? '')}
        record=${{ actor: entry.actor, target: entry.target, action: entry.action, via: entry.via, at: entry.at }}
        data=${entry.data}
        title=${entry.action}
        name=${`Details of ${entry.action}, ${dateTime(entry.at)}`}
        facts=${html`<${EntryFacts} entry=${entry} names=${names} />`}
      />
    </td>
  </tr>`;

/**
 * The action and actor filters of the audit log.
 *
 * @param
 * {{ filtered: boolean, onApply: (filters: { action: string, actor: string }) => void }}
 * props - Whether a filter is applied, and what receives the filters on submit
 * @returns {Markup} The filter form
 */
const AuditFilters = ({ filtered, onApply }) => {
  const [action, setAction] = useState('');
  const [actor, setActor] = useState('');
  /** Applies what the fields say. */
  const apply = () => onApply({ action: action.trim(), actor: actor.trim() });
  /** Empties both fields and shows every entry again. */
  const clear = () => {
    setAction('');
    setActor('');
    onApply({ action: '', actor: '' });
  };

  return html`<${FilterBar} label="Audit log filters" onSubmit=${apply}>
    <${TextField}
      label="Action"
      value=${action}
      onInput=${setAction}
      placeholder="job.cancel"
    />
    <${TextField}
      label="Actor"
      value=${actor}
      onInput=${setActor}
      placeholder="passkey:laptop"
    />
    <button type="submit"><${Icon} name="filter" />Filter</button>
    ${filtered ? html`<button type="button" class="ghost" onClick=${clear}><${Icon} name="close" />Clear</button>` : null}
  <//>`;
};

/**
 * The audit trail of every change, filterable by action and actor.
 *
 * @returns {Markup} The panel
 */
export const AuditPanel = () => {
  const [filters, setFilters] = useState({ action: '', actor: '' });
  const audit = useResource(
    signal => {
      const params = new URLSearchParams({ limit: AUDIT_LIMIT });
      if (filters.action) {
        params.set('action', filters.action);
      }

      if (filters.actor) {
        params.set('actor', filters.actor);
      }

      return api.get(`/audit?${params}`, { signal });
    },
    [filters.action, filters.actor]
  );
  /** @type {any[]} */
  const entries = audit.data?.entries ?? [];
  const filtered = Boolean(filters.action || filters.actor);

  return html`<div class="stack">
    <${AuditFilters} filtered=${filtered} onApply=${setFilters} />
    <${ErrorNotice} error=${audit.error} retry=${audit.reload} />
    <${Loaded}
      loading=${audit.loading}
      empty=${entries.length === 0}
      fallback=${html`<${Card}><${Empty} title=${filtered ? 'No matching audit entries' : 'No audit entries yet'} /><//>`}
    >
      <${AuditTable} entries=${entries} />
    <//>
  </div>`;
};

/**
 * The audit records with their available display names.
 *
 * @param {{entries:any[]}} props - Records and labels
 * @returns {Markup} The table
 */
export const AuditTable = ({ entries }) => {
  const names = useNames(
    entries.flatMap(entry => [
      actorId(entry.actor),
      targetId(entry),
      ...Object.entries(entry.data ?? {}).map(([key, value]) =>
        dataId(key, value)
      ),
    ])
  );
  return html`<${DataTable}
    class="card flush table-wrap security-table audit-table"
    caption="Audit log"
    columns=${['When', 'Who', 'Action', 'Target', 'Data']}
  >
    ${entries.map(entry => html`<${AuditRow} entry=${entry} names=${names} />`)}
  <//>`;
};
