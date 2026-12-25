import { toChildArray } from 'preact';
import { useId } from 'preact/hooks';

import { ago, DASH, dateTime, pct, sentenceCase } from '../lib/format.mjs';
import { useTick } from '../lib/hooks.mjs';
import { classes, html } from '../lib/html.mjs';
import { Icon } from './icons.mjs';
import { Notice } from './notice.mjs';
import { PagingFooter } from './paging.mjs';
import {
  LoadingStatus,
  SkeletonCard,
  SkeletonRow,
  SkeletonText,
  crossfade,
} from './skeleton.mjs';
import { Tooltip, useTruncated } from './tooltip.mjs';

/** @import { Column, Markup, Tone } from '../types.d.ts' */

/** Share of a meter above which it shows as high. */
export const METER_HIGH = 0.9;

/** Badge tones shared by jobs, approvals, requests, agents and channels. */
const STATE_TONES = /** @type {Record<string, Tone>} */ ({
  queued: 'neutral',
  leased: 'info',
  running: 'info',
  succeeded: 'ok',
  failed: 'danger',
  cancelled: 'neutral',
  parked: 'warn',
  pending: 'warn',
  approved: 'ok',
  denied: 'danger',
  expired: 'neutral',
  open: 'warn',
  closed: 'neutral',
  working: 'info',
  idle: 'ok',
  starting: 'info',
  stale: 'warn',
  needs_login: 'warn',
  needs_setup: 'warn',
  stopped: 'neutral',
  connected: 'ok',
  connecting: 'info',
  needs_pairing: 'warn',
  error: 'danger',
  busy: 'info',
  blocked: 'danger',
  backoff: 'warn',
  'out-of-service': 'danger',
  degraded: 'warn',
  down: 'danger',
  applying: 'info',
  applied: 'ok',
  conflict: 'warn',
  unknown: 'neutral',
});

/**
 * A stable, prefixed id for labels and descriptions.
 * @param {string} [prefix] - Readable start of the id
 * @returns {string} e.g. `f-P0-1`, the same on every render
 */
export const usePrefixedId = (prefix = 'f') => `${prefix}-${useId()}`;

/**
 * Page title with optional status, description and actions. All actions have
 * one height, on every page.
 * @param {{ title: string, badge?: Markup, description?: Markup, children?: Markup }} props - Header content
 * @returns {Markup} The page header
 */
export const PageHeader = ({ title, badge, description, children }) =>
  html`<header class="page-header">
    <div>
      <div class="row">
        <h1 id="page-title" tabindex="-1">${title}</h1>
        ${badge}
      </div>
      ${description ? html`<p>${description}</p>` : null}
    </div>
    ${children ? html`<div class="row control-row" data-size="medium">${children}</div>` : null}
  </header>`;

/**
 * The top of a tab or section: what it is for on the left, its actions on
 * the right. Without a description the actions still sit on the right.
 *
 * @param {{ description?: Markup, children?: Markup }} props - The
 * description and the actions
 * @returns {Markup} The header
 */
export const SectionHeader = ({ description, children }) =>
  html`<div class="section-header">
    ${description ? html`<p class="muted">${description}</p>` : null}
    ${children ? html`<div class="row control-row" data-size="medium">${children}</div>` : null}
  </div>`;

/**
 * A titled section of a page.
 *
 * @param
 * {{ title?: Markup, label?: string, actions?: Markup, children?: Markup, flush?: boolean, focusable?: boolean, id?: string, class?: string }}
 * props - Heading, the accessible name of a card without one, header actions,
 * body, `flush` for edge-to-edge content and `focusable` for keyboard scrolling
 * @returns {Markup} The card
 */
export const Card = ({
  title,
  label,
  actions,
  children,
  flush,
  focusable,
  id,
  class: extra,
}) => {
  const headingId = usePrefixedId('card');

  return html`<section
    class=${classes('card', flush && 'flush', extra)}
    id=${id}
    tabindex=${focusable ? 0 : undefined}
    aria-labelledby=${title ? headingId : undefined}
    aria-label=${title ? undefined : label}
  >
    ${
      title || actions
        ? html`<header>
            ${title ? html`<h2 id=${headingId}>${title}</h2>` : html`<span></span>`}
            ${actions ? html`<div class="row control-row" data-size="small">${actions}</div>` : null}
          </header>`
        : null
    }
    ${children}
  </section>`;
};

/**
 * Progress inside a busy button.
 *
 * @returns {Markup} The spinner, hidden from assistive tech
 */
export const Spinner = () =>
  html`<span class="spinner" aria-hidden="true"></span>`;

/**
 * Shows a failed load, with a retry button when it can be retried.
 *
 * @param
 * {{ error: Error | null | undefined, retry?: () => void, title?: string }}
 * props - The error, a retry action and a heading
 * @returns {Markup} An alert, or nothing without an error
 */
export const ErrorNotice = ({
  error,
  retry,
  title = 'Something went wrong',
}) => {
  if (!error) {
    return null;
  }

  return html`<${Notice} tone="danger" role="alert" title=${title}>
    <p>${error.message}</p>
    ${retry ? html`<button type="button" class="small" onClick=${retry}><${Icon} name="refresh" />Try again</button>` : null}
  <//>`;
};

/**
 * The general error of a form.
 *
 * @param {{ message: Markup }} props - The error text
 * @returns {Markup} An alert, or nothing without an error
 */
export const FormError = ({ message }) =>
  message
    ? html`<${Notice} tone="danger" role="alert"><p>${message}</p><//>`
    : null;

/**
 * Placeholder of an empty list.
 *
 * @param {{ title: string, icon?: string, children?: Markup }} props - Headline and
 * explanation
 * @returns {Markup} The empty state
 */
export const Empty = ({ title, icon, children }) =>
  html`<div class="empty">
    ${icon && html`<${Icon} name=${icon} />`}<strong>${title}</strong>${children}
  </div>`;

/**
 * The three states of a loaded list: a placeholder while loading, the empty state,
 * or the content.
 *
 * @param
 * {{ loading?: boolean, skeleton?: Markup, empty: boolean, fallback: Markup, children: Markup }}
 * props - Whether it loads or is empty, the empty state and the content
 * @returns {Markup} What fits the state
 */
export const Loaded = ({ loading, skeleton, empty, fallback, children }) => {
  if (loading) {
    return skeleton ?? html`<${SkeletonText} />`;
  }

  return empty ? fallback : children;
};

/** A state as the server names it, such as "ok" or "waiting for approval". */
const STATE_WORDS = /^[a-z][a-z ]*$/;

/**
 * A state reads like every other label, while a tag keeps its own spelling.
 * @param {Markup} children - A badge's text
 * @returns {Markup} The text, capitalised when it is a bare state
 */
const stateLabel = children => {
  const [text, ...rest] = toChildArray(children);
  return typeof text === 'string' && !rest.length && STATE_WORDS.test(text)
    ? sentenceCase(text)
    : children;
};

/**
 * A short label with a tone: text, never a button. A `detail` explains the
 * state in a tooltip on hover or a tap, and screen readers read it after the
 * label. One that warns also takes a Tab stop, so the keyboard shows why too.
 * An `icon` takes the dot's place, so a state reads without its colour.
 *
 * @param
 * {{ tone?: Tone, plain?: boolean, icon?: string, children: Markup, detail?: Markup, title?: string }}
 * props - Tone, `plain` for an outline, an icon, text, the detail and an optional hint
 * @returns {Markup} The badge
 */
export const Badge = ({
  tone = 'neutral',
  plain,
  icon,
  children,
  detail,
  title,
}) => {
  const names = classes('badge', tone, plain && 'plain', icon && 'iconic');
  const label = plain ? children : stateLabel(children);
  const content = icon ? html`<${Icon} name=${icon} />${label}` : label;
  if (detail) {
    const warns = tone === 'warn' || tone === 'danger';
    return html`<${Tooltip}
      content=${detail}
      description=${null}
      focusable=${warns}
    >
      <span class=${`${names} explained`} tabindex=${warns ? 0 : undefined}
        >${content}<span class="sr-only">, ${detail}</span></span
      >
    <//>`;
  }

  if (!title) {
    return html`<span class=${names}>${content}</span>`;
  }
  return html`<${HintBadge}
    names=${names}
    hint=${title}
    visible=${toChildArray(children).includes(title)}
    >${content}<//
  >`;
};

/**
 * Show a value already printed on a badge only when ellipsized.
 * @param {{names:string,hint:string,visible:boolean,children:Markup}} props - Badge content and hint
 * @returns {Markup} Badge and optional tooltip
 */
const HintBadge = ({ names, hint, visible, children }) => {
  const [ref, clipped] = useTruncated(hint);
  return html`<${Tooltip} content=${(!visible || clipped) && hint}
    ><span class=${names} ref=${visible ? ref : undefined}>${children}</span><//
  >`;
};

/**
 * A state as a badge in the tone that state has everywhere.
 *
 * @param {{ state: string | null | undefined }} props - The state, `unknown`
 * when missing
 * @returns {Markup} The badge
 */
export const StateBadge = ({ state }) => {
  const value = state ?? 'unknown';

  return html`<${Badge} tone=${STATE_TONES[value] ?? 'neutral'}
    >${sentenceCase(value.replaceAll('_', ' '))}<//
  >`;
};

/**
 * A moment as relative time that stays current, with the exact time as tooltip.
 *
 * @param {{ at: number | null | undefined, title?: string, exact?:boolean, compact?:boolean }} props - Milliseconds since the
 * epoch and an optional more specific tooltip
 * @returns {Markup} A time element, "never", or "unknown date" for one that
 * JavaScript cannot hold, such as an author date Git accepts
 */
export const Time = ({ at, title, exact, compact }) => {
  useTick();

  if (at === null || at === undefined) {
    return html`<span class="muted">never</span>`;
  }

  const date = new Date(at);
  if (Number.isNaN(date.getTime())) {
    return html`<span class="muted">unknown date</span>`;
  }

  return html`<${Tooltip} content=${title ?? dateTime(at)}
    ><time datetime=${date.toISOString()}
      >${exact ? dateTime(at) : ago(at, compact)}</time
    ><//
  >`;
};

/**
 * A labelled progress bar that turns high above 90 %.
 *
 * @param
 * {{ label: string, value: number | null | undefined, detail?: Markup, max?: number }}
 * props - Label, value out of `max`, and text instead of the percentage
 * @returns {Markup} The meter
 */
export const Meter = ({ label, value, detail, max = 100 }) => {
  const known = typeof value === 'number' && !Number.isNaN(value);

  return html`<div
    class=${`meter${known && value / max > METER_HIGH ? ' high' : ''}`}
  >
    <div class="meter-head">
      <span>${label}</span
      ><span class="muted"
        >${detail ?? (known ? pct((value / max) * 100) : DASH)}</span
      >
    </div>
    <progress
      max=${max}
      value=${known ? value : undefined}
      aria-valuetext=${known ? undefined : 'unknown'}
      aria-label=${label}
    ></progress>
  </div>`;
};

/**
 * A part of a whole as a bar with its percentage beside it. Unlike `Meter` it
 * never turns high: a large share is not a warning.
 *
 * @param {{ label: string, value: number }} props - Accessible name of the
 * bar, and the share in percent
 * @returns {Markup} The bar and the percentage
 */
export const ShareBar = ({ label, value }) =>
  html`<div class="portion-bar">
    <progress max="100" value=${value} aria-label=${label}></progress>
    <span class="muted small">${pct(value)}</span>
  </div>`;

/**
 * A key figure, optionally linking to where it comes from.
 *
 * @param {{ label: string, value: Markup, href?: string, hint?: string, detail?: string }} props
 * - Label, figure, link and a small note
 * @returns {Markup} The stat tile
 */
export const Stat = ({ label, value, href, hint, detail }) => {
  const body = html`<span class="label">${label}</span
    ><span class="value">${value}</span>
    ${hint ? html`<span class="muted small">${hint}</span>` : null}`;

  return href
    ? html`<${Tooltip} content=${detail}
        ><a class="stat" href=${href}>${body}</a><//
      >`
    : html`<div class="stat">${body}</div>`;
};

/**
 * One column header of a data table.
 *
 * @param {{ column: Column }} props - The column
 * @returns {Markup} The header cell
 */
const ColumnHeader = ({ column }) => {
  if (typeof column === 'string') {
    return html`<th scope="col">${column}</th>`;
  }

  const label = column.hidden
    ? html`<span class="sr-only">${column.label}</span>`
    : column.label;

  return html`<th scope="col" aria-sort=${column.sort} class=${column.class}>
    ${label}
  </th>`;
};

/** The header of a table's last column, which holds row actions. */
export const ACTIONS_COLUMN = { label: 'Actions', hidden: true };

/**
 * @param {Markup} caption - The table's accessible name
 * @returns {string} A spoken status even for rich captions
 */
const tableStatus = caption =>
  typeof caption === 'string' ? `Loading ${caption}` : 'Loading table';

/**
 * The table element of a DataTable: caption, headers and rows, with a
 * placeholder row while it loads or more rows follow.
 *
 * @param
 * {{ caption: Markup, columns: (Column | null)[], busy?: boolean, more?: boolean, paging?: boolean, detail?: boolean, children: Markup }}
 * props - Caption, column headers, loading and paging state, and the rows
 * @returns {Markup} The table
 */
const TableContent = ({
  caption,
  columns,
  busy,
  more,
  paging,
  detail,
  children,
}) =>
  html`<table aria-busy=${busy || paging}>
    <caption class="sr-only">
      ${caption}
    </caption>
    <thead>
      <tr>
        ${columns.map(column => (column ? html`<${ColumnHeader} column=${column} />` : null))}
      </tr>
    </thead>
    <tbody key=${busy ? 'loading' : 'rows'} ref=${busy ? crossfade : null}>
      ${!busy && children}
      ${busy || more ? html`<${SkeletonRow} columns=${columns.filter(Boolean).length} detail=${detail} />` : null}
    </tbody>
  </table>`;

/**
 * Lets the keyboard scroll a table that is wider than its box and has nothing
 * else to focus. A ref callback, so the table needs no hooks.
 *
 * @param {HTMLElement} box - The scroll container
 * @returns {() => void} Stops watching it
 */
const scrollable = box => {
  /** Makes the box a stop of its own only while it is the only way. */
  const sync = () => {
    const scrolls = box.scrollWidth > box.clientWidth;
    const reached = box.querySelector('a[href], button, input, select');
    if (scrolls && !reached) {
      box.tabIndex = 0;
    } else {
      box.removeAttribute('tabindex');
    }
  };
  const observer = new ResizeObserver(sync);
  observer.observe(box);
  for (const table of box.querySelectorAll('table')) {
    observer.observe(table);
  }
  sync();

  return () => observer.disconnect();
};

/**
 * A data table with an accessible caption, inside a scroll container.
 *
 * @param
 * {{ footer?: Markup, caption: Markup, columns: (Column | null)[], busy?: boolean, paging?: import('./paging.mjs').Paging | null, detail?: boolean, card?: boolean, class?: string, children: Markup }}
 * props - Caption, column headers (null ones are skipped), `card` to sit in a
 * card of its own edge to edge, the wrapper's classes, and the rows
 * @returns {Markup} The table
 */
export const DataTable = ({
  caption,
  footer,
  columns,
  card,
  class: wrapper = 'table-wrap',
  busy,
  paging,
  detail,
  children,
}) => {
  const busyLabel = tableStatus(caption);
  const width = columns.filter(Boolean).length;
  if (busy && card) {
    return html`<${SkeletonCard}
      shape="table"
      columns=${width}
      detail=${detail}
      label=${busyLabel}
    />`;
  }
  const content = html`<${TableContent}
    caption=${caption}
    columns=${columns}
    busy=${busy}
    more=${Boolean(paging?.next)}
    paging=${paging?.busy}
    detail=${detail}
    >${children}<//
  >`;
  const frame = card
    ? classes('card flush table-wrap', wrapper !== 'table-wrap' && wrapper)
    : wrapper;
  const table = html`<div ref=${scrollable} class=${frame}>
    ${busy ? html`<${LoadingStatus} label=${busyLabel} />` : null}
    ${footer ? html`<div class="page-scroll">${content}</div>` : content}
    ${footer}
  </div>`;
  return paging
    ? html`${table}<${PagingFooter} table paging=${paging} />`
    : table;
};

// Moved to its own module with KeyValues; pages written before still import it
// from here.
export { Entry } from './key-values.mjs';
