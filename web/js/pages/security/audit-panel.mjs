import { useState } from 'preact/hooks';

import { DataCell } from '../../components/data-details.mjs';
import { TextField } from '../../components/fields.mjs';
import { Icon } from '../../components/icons.mjs';
import { Entry, KeyValues } from '../../components/key-values.mjs';
import { FilterBar } from '../../components/list-controls.mjs';
import {
  Card,
  CliHint,
  DataTable,
  Empty,
  ErrorNotice,
  Loaded,
  Time,
} from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { DASH, dateTime } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** Most audit entries shown at once. */
const AUDIT_LIMIT = '200';

/**
 * The dashboard page of an audit target, for the kinds of id that have one.
 *
 * @param {string | null} target - The entry's target
 * @returns {string | null} The page's path, or null
 */
const targetPath = target => {
  if (target?.startsWith('j_')) {
    return `/jobs/${target}`;
  }

  if (target?.startsWith('r_')) {
    return `/requests/${target}`;
  }

  return null;
};

/**
 * The target of an entry, a link to its page when it has one.
 *
 * @param {{ target: string | null }} props - The entry's target
 * @returns {Markup} The target
 */
const Target = ({ target }) => {
  if (!target) {
    return DASH;
  }

  const path = targetPath(target);

  return path
    ? html`<a href=${href(path)}><code>${target}</code></a>`
    : html`<code>${target}</code>`;
};

/**
 * What the details of an entry say before its data: who did it, through
 * which surface, when, and to what.
 *
 * @param {{ entry: any }} props - An entry of GET /audit
 * @returns {Markup} The facts
 */
const EntryFacts = ({ entry }) =>
  html`<${KeyValues} small=${true}>
    <${Entry} term="Actor">
      ${entry.actor} <span class="muted">via ${entry.via}</span>
    <//>
    <${Entry} term="When">${dateTime(entry.at)} (<${Time} at=${entry.at} />)<//>
    <${Entry} term="Target"><${Target} target=${entry.target} /><//>
  <//>`;

/**
 * One audit entry, its data summed up in one line.
 *
 * @param {{ entry: any }} props - An entry of GET /audit
 * @returns {Markup} The table row
 */
const AuditRow = ({ entry }) =>
  html`<tr>
    <td class="small nowrap" title=${dateTime(entry.at)}>
      <${Time} at=${entry.at} />
    </td>
    <td class="small">
      ${entry.actor}
      <div class="muted">${entry.via}</div>
    </td>
    <td><code>${entry.action}</code></td>
    <td class="small">${entry.target ?? DASH}</td>
    <td class="small nowrap">
      <${DataCell}
        data=${entry.data}
        title=${entry.action}
        name=${`Details of ${entry.action}, ${dateTime(entry.at)}`}
        facts=${html`<${EntryFacts} entry=${entry} />`}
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
      <${DataTable}
        card=${true}
        caption="Audit log"
        columns=${['When', 'Who', 'Action', 'Target', 'Data']}
      >
        ${entries.map(entry => html`<${AuditRow} entry=${entry} />`)}
      <//>
    <//>
    <${CliHint} cli="vespiary audit --limit 200" />
  </div>`;
};
