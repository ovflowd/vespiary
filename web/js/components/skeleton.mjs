import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { classes, html } from '../lib/html.mjs';

/** @import { Markup } from '../types.d.ts' */

/** @typedef {{count?:number, label?:string}} Placeholder */

/**
 * Keep a visual copy out of layout while Preact swaps in the real content.
 * @param {HTMLElement} element - The outgoing placeholder
 * @returns {() => void} Callback that runs the deferred operation.
 */
export const crossfade = element => () => {
  const parent = element.parentElement;
  if (
    !parent ||
    // Content that came before the placeholder showed has nothing to replace.
    !element.checkVisibility({ visibilityProperty: true }) ||
    !matchMedia('(prefers-reduced-motion: no-preference)').matches
  ) {
    return;
  }
  const { left, top, width, height } = element.getBoundingClientRect();
  const copy = /** @type {HTMLElement} */ (element.cloneNode(true));
  queueMicrotask(() => {
    if (!parent.isConnected || !width || !height) {
      return;
    }
    copy.setAttribute('aria-hidden', 'true');
    copy.classList.add('sk-outgoing');
    (parent.closest('dialog[open]') ?? document.body).append(copy);
    const bounds = {
      left: `${left}px`,
      top: `${top}px`,
      width: `${width}px`,
      height: `${height}px`,
    };
    const fade = copy.animate(
      [
        { ...bounds, opacity: 1 },
        { ...bounds, opacity: 0 },
      ],
      150
    );
    const remove = copy.remove.bind(copy);
    fade.addEventListener('finish', remove);
    fade.addEventListener('cancel', remove);
  });
};

/** The placeholder that speaks, while it is on screen.
 * @type {HTMLElement | null} */
let speaker = null;

/**
 * Keep the live region outside the busy subtree so its announcement isn't
 * deferred. The first placeholder on screen speaks for those that join it, or
 * a page with twenty of them would say "Loading" twenty times.
 * @param {{label:string}} props - What is loading
 * @returns {Markup} Markup for the sr only.
 */
export const LoadingStatus = ({ label }) => {
  const own = useRef(/** @type {HTMLElement | null} */ (null));
  const [speaks, setSpeaks] = useState(false);
  useLayoutEffect(() => {
    if (label && !speaker?.isConnected) {
      speaker = own.current;
      setSpeaks(true);
    }
  }, [label]);
  return (
    label &&
    html`<span ref=${own} class="sr-only" role=${speaks ? 'status' : undefined}
      >${speaks && label}</span
    >`
  );
};

/**
 * @param {Placeholder} props - Lines of text in an otherwise available section
 * @returns {Markup} Markup for the loading status.
 */
export const SkeletonText = ({ count = 3, label = 'Loading' }) =>
  html`<${LoadingStatus} label=${label} />
    <span ref=${crossfade} class="sk-text" aria-busy="true">
      ${Array.from({ length: count }, () => html`<span class="sk-line"></span>`)}
    </span>`;

/**
 * @param {Placeholder & {columns?:number,detail?:boolean}} props - List items or cells in a busy table body
 * @returns {Markup} Markup for the loading status, or no content when hidden.
 */
export const SkeletonRow = ({
  count = 4,
  columns,
  detail,
  label = 'Loading',
}) => {
  if (columns) {
    return html`${Array.from(
      { length: count },
      () =>
        html`<tr class="sk-row" aria-hidden="true">
          ${Array.from({ length: columns }, (_, index) => html`<td><span class="sk-line"></span>${detail && index === 1 ? html`<span class="sk-line"></span>` : null}</td>`)}
        </tr>`
    )}`;
  }
  return html`<${LoadingStatus} label=${label} />
    <div ref=${label ? crossfade : null} class="sk-list" aria-busy="true">
      ${Array.from({ length: count }, () => html`<div class="sk-item"><span></span><span></span><span></span></div>`)}
    </div>`;
};

/**
 * One background carries the highlight across the whole card and its contents.
 * @param {Placeholder & {grid?:string, class?:string, shape?:'card'|'stat'|'form'|'charts'|'list'|'table', rows?:number, columns?:number, detail?:boolean}} props - Layout and expected content
 * @returns {Markup} A single card or the same grid as the loaded collection
 */
export const SkeletonCard = ({
  grid,
  class: extra,
  shape = 'card',
  count = grid ? 4 : 1,
  rows = 4,
  columns = 6,
  detail,
  label = 'Loading',
}) => {
  /**
   * Keep table rows in a real table even before its headers are known.
   * @returns {Markup} Markup for the skeleton row.
   */
  const content = () => {
    if (shape === 'table') {
      return html`<table aria-hidden="true">
        <tbody>
          <${SkeletonRow} columns=${columns} count=${rows} detail=${detail} />
        </tbody>
      </table>`;
    }
    if (shape === 'charts') {
      return html`<span class="chart"></span><span class="chart"></span
        ><span class="sk-summary"></span>`;
    }
    if (shape === 'list') {
      return html`<${SkeletonRow} count=${rows} label="" />`;
    }
    return html`<span class="sk-summary"></span
      >${shape !== 'stat' && html`<span class="sk-action"></span>`}`;
  };
  const cards = Array.from(
    { length: count },
    () =>
      html` <div
        ref=${grid ? null : crossfade}
        class=${classes('sk-card', shape !== 'card' && `sk-${shape}`, extra)}
        aria-busy="true"
      >
        <span class="sk-title"></span>
        ${content()}
      </div>`
  );
  return html`<${LoadingStatus}
      label=${label}
    />${grid ? html`<div ref=${crossfade} class=${grid} aria-busy="true">${cards}</div>` : cards}`;
};
