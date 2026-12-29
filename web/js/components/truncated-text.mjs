import { cloneElement } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { html, wordsOf } from '../lib/html.mjs';
import { Tooltip } from './tooltip.mjs';

/** @import { VNode } from 'preact' */
/** @import { Markup } from '../types.d.ts' */

/**
 * Prefer the original work item. Filter legacy generated round headings
 * when a filtered or paginated result omits the root.
 * @param {string} title - Stored title
 * @param {string} [root] - Work item's title
 * @returns {string} Display title
 */
export const workTitle = (title, root) =>
  (root || title).replace(
    /^(?:Fix:\s*|Fix\s+(?=Fix(?:[:\s]|$))|(?:(?:Fix|Review) )+round \d+:\s*)+/u,
    ''
  ) ||
  root ||
  title;

/**
 * Whether a label shows less than all of its text: past its line, or past the
 * lines a stylesheet clamps it to.
 * @param {Element} part - The label
 * @param {boolean} [multiline] - Whether it wraps in a box of fixed height
 * @returns {boolean} True when some of it is cut off
 */
const isCut = (part, multiline) =>
  part.scrollWidth > part.clientWidth ||
  ((multiline || getComputedStyle(part).webkitLineClamp !== 'none') &&
    part.scrollHeight > part.clientHeight);

/**
 * Attach the overflow tooltip to the original control so focus and clicks
 * keep working. Composite controls mark their shrinking parts with .truncate.
 * @param {{text:string, original?:string, detail?:Markup, composite?:boolean, multiline?:boolean, toggleOnClick?:boolean, children:VNode<any>}} props - Visible value, stored title, control description and trigger
 * @returns {Markup} Trigger and its overflow tooltip
 */
export const TruncatedText = ({
  text,
  original,
  detail,
  composite,
  multiline,
  toggleOnClick,
  children,
}) => {
  const ref = useRef(/** @type {HTMLElement|null} */ (null));
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const trigger = ref.current;
    if (!trigger) {
      return undefined;
    }
    const parts = composite
      ? Array.from(trigger.querySelectorAll('.truncate'))
      : [trigger];
    /**
     * Recheck after a column resize or a live update.
     * @returns {void} No return value.
     */
    const measure = () => setCut(parts.some(part => isCut(part, multiline)));
    let frame = 0;
    // Updating the tooltip can change layout during the observer's delivery.
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    parts.forEach(part => observer.observe(part));
    measure();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [text, composite, multiline]);
  const changed = original && original !== text;
  let content = detail;
  if (changed) {
    content = html`${text}<br />Full title:
      ${original}${detail && html`<br />${detail}`}`;
  } else if (cut && !wordsOf(detail).includes(text)) {
    content = detail ? html`${text}<br />${detail}` : text;
  }
  const interactive = children.type === 'a' || children.type === 'button';
  const trigger = cloneElement(children, {
    ref,
    ...(!composite && {
      class: `single-value truncate ${children.props.class ?? ''}`,
    }),
  });
  return html`<${Tooltip}
    content=${content}
    preferBelow=${multiline}
    description=${children.props['aria-description'] ? null : (detail ?? null)}
    toggleOnClick=${toggleOnClick ?? !interactive}
    >${trigger}<//
  >`;
};

/**
 * A job link with the stored title available even when prefixes were removed.
 * @param {{job:any, href:string, class?:string, description?:string, onClick?:()=>void}} props - Job, destination and what else a click does
 * @returns {Markup} Job link
 */
export const JobTitle = ({ job, href, class: extra, description, onClick }) => {
  const title = job.title ?? job.id;
  const original = job.originalTitle ?? title;
  const text = workTitle(title, job.autopilot?.rootTitle);
  return html`<${TruncatedText}
    text=${text}
    original=${original}
    detail=${description ?? (job.state ? [job.state, job.provider, job.relations?.[0]?.type, job.createdAt && new Date(job.createdAt).toLocaleString()].filter(Boolean).join(' · ') : undefined)}
    ><a
      aria-description=${description}
      class=${extra}
      href=${href}
      onClick=${onClick}
      >${text}</a
    ><//
  >`;
};
