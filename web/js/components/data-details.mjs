import { useState } from 'preact/hooks';

import { DASH, plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { humanize } from '../lib/settings-labels.mjs';
import { CopyButton } from './buttons/copy-button.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { Modal } from './dialog.mjs';
import { Entry, KeyValues } from './key-values.mjs';
import { Badge } from './ui/badge.mjs';

/** @import { Markup } from '../types.d.ts' */

/** What the server writes in place of a value under a credential-like key. */
const REDACTED = '[redacted]';

/** The most fields a summary shows. */
const SUMMARY_FIELDS = 2;

/** The longest key a summary shows, in characters. */
const SUMMARY_KEY_MAX = 16;

/**
 * Keys that say the most about a record at a glance, put first in a summary.
 */
const SUMMARY_KEYS = [
  'selfApproved',
  'target',
  'project',
  'kind',
  'person',
  'label',
  'client',
  'to',
  'priority',
  'ok',
];

/** How deep the details list nests before it shows the rest as JSON. */
const MAX_DEPTH = 8;

/**
 * Whether a value is a plain object, not an array or null.
 *
 * @param {unknown} value - The value
 * @returns {value is Record<string, unknown>} True for an object
 */
const isRecord = value =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A copy of the data without the values the server redacted, and how many it
 * left out, so not even the mask is shown as if it were a value.
 *
 * @param {unknown} value - The data
 * @returns {{ value: unknown, hidden: number }} The data shown and the count
 */
export const withoutRedacted = value => {
  if (Array.isArray(value)) {
    const items = value.map(withoutRedacted);

    return {
      value: items.map(item => item.value),
      hidden: items.reduce((sum, item) => sum + item.hidden, 0),
    };
  }

  if (!isRecord(value)) {
    return { value, hidden: 0 };
  }

  let hidden = 0;
  /** @type {Record<string, unknown>} */
  const kept = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === REDACTED) {
      hidden += 1;
      continue;
    }

    const inner = withoutRedacted(item);
    hidden += inner.hidden;
    kept[key] = inner.value;
  }

  return { value: kept, hidden };
};

/**
 * The few short top-level fields of a record worth showing inline: the
 * telling keys first, then the others in order, only those whose value is a
 * string, a number or a boolean.
 *
 * @param {unknown} data - The record's data
 * @param {number} [limit] - The most fields to return
 * @returns {[string, string][]} Up to two keys and their values as text
 */
export const dataSummary = (data, limit = SUMMARY_FIELDS) => {
  if (!isRecord(data)) {
    return [];
  }

  const keys = Object.keys(data);
  const ordered = [
    ...SUMMARY_KEYS.filter(key => keys.includes(key)),
    ...keys.filter(key => !SUMMARY_KEYS.includes(key)),
  ];

  return ordered
    .flatMap(key => {
      const value = data[key];
      const shown =
        typeof value === 'number' || typeof value === 'boolean'
          ? String(value)
          : value;
      if (
        typeof shown !== 'string' ||
        shown === '' ||
        shown === REDACTED ||
        key.length > SUMMARY_KEY_MAX ||
        /\s{2,}|\n/.test(shown)
      ) {
        return [];
      }

      return [/** @type {[string, string]} */ ([key, shown])];
    })
    .slice(0, limit);
};

/**
 * One value of the data, as text: nested objects as an indented list of
 * their own, arrays as a list, strings wrapped.
 *
 * @param {{ value: unknown, depth: number }} props - The value and how deep
 * it sits
 * @returns {Markup} The value
 */
const DataValue = ({ value, depth }) => {
  if (value === null || value === undefined) {
    return html`<span class="muted">null</span>`;
  }

  if (typeof value !== 'object') {
    return typeof value === 'string'
      ? html`<span class="data-string">${value}</span>`
      : html`<code>${String(value)}</code>`;
  }

  if (depth >= MAX_DEPTH) {
    return html`<code class="data-string">${JSON.stringify(value)}</code>`;
  }

  if (Array.isArray(value)) {
    return value.length === 0
      ? html`<span class="muted">empty list</span>`
      : html`<ol class="data-list">
          ${value.map(item => html`<li><${DataValue} value=${item} depth=${depth + 1} /></li>`)}
        </ol>`;
  }

  return html`<${DataTree} data=${value} depth=${depth + 1} />`;
};

/**
 * Data as a readable list of keys and values, nested objects indented under
 * their key, arrays as lists. Everything is text: nothing in the data is read
 * as markup.
 *
 * @param {{ data: unknown, depth?: number }} props - The data, and how deep
 * the list sits in another
 * @returns {Markup} The list
 */
export const DataTree = ({ data, depth = 0 }) => {
  if (!isRecord(data)) {
    return html`<${DataValue} value=${data} depth=${depth} />`;
  }

  const entries = Object.entries(data);
  if (entries.length === 0) {
    return html`<span class="muted">empty</span>`;
  }

  return html`<${KeyValues} small=${true} class="data-tree">
    ${entries.map(([key, value]) => html`<${Entry} term=${key}><${DataValue} value=${value} depth=${depth} /><//>`)}
  <//>`;
};

/**
 * The data of a table row, compact: a few short fields as badges and a button
 * that opens every field in a modal, after the row's own facts, with the JSON
 * to copy. A row without data or record shows a dash. The cell stays one line, so the
 * table keeps one line per row.
 *
 * @param
 * {{ data: unknown, title: string, name: string, facts?: Markup, summaryLabel?: (key:string,value:string)=>Markup|null|undefined, record?: Record<string,unknown> }}
 * props - The data, the modal's title, the button's accessible name (which
 * row it opens, such as "Details of Job cancel"), what the modal shows about
 * the row before its data, and what to say instead of a field: its name when
 * it has one, null to leave it to the modal
 * @returns {Markup} The summary and its modal
 */
export const DataCell = ({
  data,
  title,
  name,
  facts,
  summaryLabel,
  record,
}) => {
  const [open, setOpen] = useState(false);
  if (
    !record &&
    (data === null ||
      data === undefined ||
      (isRecord(data) && Object.keys(data).length === 0))
  ) {
    return DASH;
  }

  const shown = open ? withoutRedacted(data) : { value: data, hidden: 0 };
  const badges = dataSummary(shown.value, Infinity)
    .flatMap(([key, value]) => {
      const label = summaryLabel?.(key, value);
      return label === null
        ? []
        : html`<${Badge}
            plain
            title=${typeof label === 'string' ? label : value}
            >${label ?? `${humanize(key)}: ${value}`}<//
          >`;
    })
    .slice(0, SUMMARY_FIELDS);
  return html`<span class="data-cell">
    ${badges}
    <${IconButton} label=${name} icon="info" onClick=${() => setOpen(true)} />
    <${Modal}
      open=${open}
      title=${title}
      onClose=${() => setOpen(false)}
      wide=${true}
    >
      ${facts}
      <section class="data-details" aria-label="Data">
        <${DataTree} data=${shown.value} />
        ${
          shown.hidden > 0
            ? html`<p class="muted small">
                ${plural(shown.hidden, 'field')} hidden: the server redacted
                ${shown.hidden === 1 ? 'it' : 'them'}.
              </p>`
            : null
        }
      </section>
      <div class="row">
        <${CopyButton}
          text=${open ? JSON.stringify(record ? { ...record, data: shown.value } : shown.value, null, 2) : ''}
          label="Copy JSON"
        />
      </div>
    <//>
  </span>`;
};
