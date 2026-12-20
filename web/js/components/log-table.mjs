import { classes, html } from '../lib/html.mjs';
import { navigate } from '../lib/router.mjs';
import { ProjectLink } from './project-link.mjs';
import { SeverityMeter } from './severity-meter.mjs';
import { TruncatedText, workTitle } from './truncated-text.mjs';
import { DataTable, Time } from './ui.mjs';
import { UserLink } from './user-link.mjs';

/** @import { Markup } from '../types.d.ts' */

/** @typedef {string | {text:string, href:string} | {text:string,personId:string,href?:never,actor?:string,via?:string} | {text:string,href?:never,project:import('./project-link.mjs').Project}} Part */

/**
 * One line of the log as the table shows it.
 *
 * @typedef {object} LogRow
 * @property {string} id - Unique in the table
 * @property {string} category - e.g. `Jobs`
 * @property {string} event - What happened, e.g. `Job failed`
 * @property {string} type - The event type or audit action, e.g. `job.failed`
 * @property {string} description - What it was about, on one line
 * @property {Part[]} [parts] - Linked message fragments
 * @property {string} [tooltip] - Message and original fields
 * @property {string} level - Its severity, e.g. `warning`
 * @property {string} node - The node that wrote it, empty for none
 * @property {number} at - When, in ms since the epoch
 * @property {string} [href] - The page of what it is about, e.g.
 * `#/jobs/j_1`
 * @property {boolean} [fresh] - Arrived live since the page loaded
 */

/**
 * Opens a row's page, unless the click was on a control or link in it.
 *
 * @param {MouseEvent} event - The click
 * @param {string | undefined} link - The row's page
 * @returns {void}
 */
const openRow = (event, link) => {
  const target = /** @type {Element | null} */ (event.target);

  if (link && !target?.closest('a, button')) {
    navigate(link.replace(/^#/, ''));
  }
};

/**
 * Render only structured references as links.
 * @param {Part} part - Message fragment
 * @param {number} at - Event timestamp
 * @returns {Markup} Text or a link
 */
const renderPart = (part, at) => {
  if (typeof part === 'string') {
    return part;
  }
  if ('project' in part) {
    return html`<${ProjectLink} project=${part.project} />`;
  }
  if ('personId' in part) {
    return html`<${UserLink}
      at=${at}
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
 * One line of the log.
 *
 * @param {{ row: LogRow }} props - The line
 * @returns {Markup} The table row
 */
const LogLine = ({ row }) =>
  html`<tr
    class=${classes('log-row', row.href && 'clickable', row.fresh && 'fresh')}
    onClick=${(/** @type {MouseEvent} */ event) => openRow(event, row.href)}
  >
    <td class="nowrap small muted">${row.category}</td>
    <td class="nowrap">
      ${row.href ? html`<a href=${row.href}>${row.event}</a>` : row.event}
      <div class="muted small mono">${row.type}</div>
    </td>
    <td class="log-description">
      <${TruncatedText} text=${row.description} detail=${row.tooltip}
        ><span class="log-text" aria-description=${row.tooltip}
          >${row.parts?.map(part => renderPart(part, row.at)) ?? row.description}</span
        ><//
      >
    </td>
    <td class="nowrap"><${SeverityMeter} level=${row.level} /></td>
    <td class="nowrap small muted">${row.node}</td>
    <td class="nowrap small"><${Time} at=${row.at} /></td>
  </tr>`;

/**
 * The log as a dense table, newest first: what happened, about what, how
 * bad and when. A row with a page opens it on a click; its description, cut
 * to one line, shows whole on hover. On a phone the category and node
 * columns go.
 *
 * @param {{ rows: LogRow[], busy?:boolean, paging?:import('./paging.mjs').Paging, caption?: string }} props - The lines, and the
 * table's accessible name
 * @returns {Markup} The table
 */
export const LogTable = ({ rows, busy, paging, caption = 'Log' }) =>
  html`<div class="log-table">
    <${DataTable}
      busy=${busy}
      paging=${paging}
      detail
      card=${true}
      caption=${caption}
      columns=${['Category', 'Event', 'Description', 'Severity', 'Node', 'Time']}
    >
      ${rows.map(row => html`<${LogLine} key=${row.id} row=${row} />`)}
    <//>
  </div>`;
