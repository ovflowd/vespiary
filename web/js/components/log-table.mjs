import { useState } from 'preact/hooks';

import { dateTime } from '../lib/format.mjs';
import { classes, html } from '../lib/html.mjs';
import { navigate } from '../lib/router.mjs';
import { CopyButton } from './buttons/copy-button.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { DataTree, withoutRedacted } from './data-details.mjs';
import { Modal } from './dialog.mjs';
import { ProjectLink } from './project-link.mjs';
import { SeverityMeter } from './severity-meter.mjs';
import { workTitle } from './truncated-text.mjs';
import { DataTable } from './ui/data-table.mjs';
import { Time } from './ui/time.mjs';
import { UserLink } from './user-link.mjs';

/** @import { Paging } from './paging.mjs' */
/** @import { Project } from './project-link.mjs' */
/** @import { Markup } from '../types.d.ts' */

const DETAILS_COLUMN = { label: 'Details', hidden: true };

/** @typedef {string | {text:string, href:string} | {text:string,personId:string,href?:never,actor?:string,via?:string} | {text:string,href?:never,project:Project}} Part */

/**
 * One line of the log as the table shows it.
 *
 * @typedef {object} LogRow
 * @property {string} id - Unique in the table
 * @property {string} category - e.g. `Jobs`
 * @property {string} event - What happened, e.g. `Job failed`
 * @property {string} description - What it was about, on one line
 * @property {Part[]} [parts] - Linked message fragments
 * @property {Part[]} [author] - Who did it, on a line of its own
 * @property {Record<string, unknown>} [record] - The entry as it was written,
 * with its codes and ids, for its details
 * @property {string} level - Its severity, e.g. `warning`
 * @property {string} node - The node that wrote it, empty for none
 * @property {number} at - When, in ms since the epoch
 * @property {string} [href] - The page of what it is about, e.g.
 * `#/jobs/j_1`
 * @property {boolean} [fresh] - Arrived live since the page loaded
 */

/**
 * Opens a row's page, unless the click was on a control or link in it, or in
 * the details, whose dialog is inside the row.
 *
 * @param {MouseEvent} event - The click
 * @param {string | undefined} link - The row's page
 * @returns {void}
 */
const openRow = (event, link) => {
  const target = /** @type {Element | null} */ (event.target);

  if (link && !target?.closest('a, button, dialog')) {
    navigate(link.replace(/^#/, ''));
  }
};

/**
 * Render only structured references as links.
 * @param {Part} part - Message fragment
 * @returns {Markup} Text or a link
 */
const renderPart = part => {
  if (typeof part === 'string') {
    return part;
  }
  if ('project' in part) {
    return html`<${ProjectLink} project=${part.project} />`;
  }
  if ('personId' in part) {
    return html`<${UserLink}
      personId=${part.personId}
      actor=${part.actor}
      via=${part.via}
      name=${part.text}
    />`;
  }
  return html`<a href=${part.href}
    >${part.href.includes('/jobs/') ? workTitle(part.text) : part.text}</a
  >`;
};

/**
 * Who did it, apart from the description: a title that an agent chose can
 * neither cut it off nor read as it.
 *
 * @param {{ parts?: Part[] }} props - The author
 * @returns {Markup} The line
 */
const Author = ({ parts }) =>
  parts?.length
    ? html`<p class="log-by muted small">By ${parts.map(renderPart)}</p>`
    : null;

/**
 * An entry with all its fields, behind a small button: the only place that
 * shows codes and ids.
 *
 * @param {{ row: LogRow }} props - The line
 * @returns {Markup} The button and its dialog
 */
const LogDetails = ({ row }) => {
  const [open, setOpen] = useState(false);
  const { value } = withoutRedacted(open ? row.record : null);

  return html`<${IconButton}
      icon="info"
      label=${`Details of ${row.event}`}
      tooltip="Details"
      onClick=${() => setOpen(true)}
    />
    ${
      open &&
      html`<${Modal}
        open
        title=${row.event}
        onClose=${() => setOpen(false)}
        wide
      >
        ${row.description && html`<p>${row.description}</p>`}
        <${Author} parts=${row.author} />
        <p class="muted small">
          ${[row.category, row.node, dateTime(row.at)].filter(Boolean).join(' · ')}
        </p>
        <${DataTree} data=${value} />
        <div class="row">
          <${CopyButton}
            text=${JSON.stringify(value, null, 2)}
            label="Copy JSON"
          />
        </div>
      <//>`
    }`;
};

/**
 * One line of the log. The event links to its page unless the description
 * does already.
 *
 * @param {{ row: LogRow }} props - The line
 * @returns {Markup} The table row
 */
const LogLine = ({ row }) => {
  const linked = row.parts?.some(
    part => typeof part !== 'string' && part.href === row.href
  );

  return html`<tr
    class=${classes('log-row', row.href && 'clickable', row.fresh && 'fresh')}
    onClick=${(/** @type {MouseEvent} */ event) => openRow(event, row.href)}
  >
    <td class="log-event">
      ${row.href && !linked ? html`<a href=${row.href}>${row.event}</a>` : row.event}
      <div class="muted small">${row.category}</div>
    </td>
    <td class="log-message">
      <div>${row.parts?.map(renderPart) ?? row.description}</div>
      <${Author} parts=${row.author} />
    </td>
    <td class="nowrap"><${SeverityMeter} level=${row.level} /></td>
    <td class="nowrap small muted log-node">${row.node}</td>
    <td class="nowrap small"><${Time} at=${row.at} compact /></td>
    <td class="actions-cell">
      ${row.record && html`<${LogDetails} row=${row} />`}
    </td>
  </tr>`;
};

/**
 * The log as a dense table, newest first: what happened, about what, how
 * bad and when. A row with a page opens it on a click. A description has two
 * lines, and all of them while one of its links has the focus. On a phone the
 * description goes below the rest of its row, without category and node.
 *
 * @param {{ rows: LogRow[], busy?:boolean, paging?:Paging, caption?: string }} props - The lines, and the
 * table's accessible name
 * @returns {Markup} The table
 */
export const LogTable = ({ rows, busy, paging, caption = 'Log' }) =>
  html`<div class="log-list">
    <${DataTable}
      busy=${busy}
      paging=${paging}
      detail
      card=${true}
      caption=${caption}
      columns=${['Event', 'Description', 'Severity', 'Node', 'Time', DETAILS_COLUMN]}
    >
      ${rows.map(row => html`<${LogLine} key=${row.id} row=${row} />`)}
    <//>
  </div>`;
