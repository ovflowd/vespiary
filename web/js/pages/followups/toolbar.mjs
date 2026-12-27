import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { FilterChips } from '../../components/filter-chips.mjs';
import { FilterBar } from '../../components/list-controls.mjs';
import { sentenceCase } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { classLabel, statuses, statusLabel } from './filters.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @import { defaults } from './filters.mjs' */

/**
 * @param {{facets?:Record<string,string[]>, filters:typeof defaults,counts:Record<string,number>,apply:(changes:Partial<typeof defaults>)=>void}} props - Registry facets
 * @returns {Markup} Controls for filtering by status and project facets
 */
export function FindingFilters({ facets, filters, counts, apply }) {
  /** @param {'project'|'severity'|'category'} key - Facet
   * @param {string} label - Its name
   * @param {(value:string)=>string} [name] - How a value reads
   * @returns {Markup} A select field tied to one filter facet
   */
  const facet = (key, label, name = value => value) =>
    html`<${SelectField}
      label=${label}
      value=${filters[key]}
      onChange=${(/** @type {string} */ value) => apply({ [key]: value })}
      options=${[
        { value: '', label: 'All' },
        ...[...new Set([...(facets?.[key] ?? []), filters[key]])]
          .filter(Boolean)
          .toSorted()
          .map(value => ({ value, label: name(value) })),
      ]}
    />`;
  return html`<${FilterChips}
      label="Status"
      value=${filters.status}
      onChange=${(/** @type {string} */ status) => apply({ status })}
      chips=${statuses.map(status => ({
        value: status,
        label: statusLabel(status),
        detail:
          status === 'Open' &&
          html`<span class="chip-count">${counts[status] ?? 0}</span>`,
      }))}
    />
    <${FilterBar}
      label="Filter follow-ups"
      active=${[filters.project, filters.category, filters.severity].filter(Boolean).length}
    >
      <${TextField}
        label="Search"
        type="search"
        placeholder="Finding or file"
        value=${filters.search}
        onInput=${(/** @type {string} */ search) => apply({ search })}
      />
      ${facet('project', 'Project')} ${facet('category', 'Class', classLabel)}
      ${facet('severity', 'Severity', sentenceCase)}
    <//>`;
}
