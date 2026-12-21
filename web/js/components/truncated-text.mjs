import { cloneElement } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { Tooltip } from './tooltip.mjs';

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
    /^(?:Fix:\s*|(?:(?:Fix|Review) )+round \d+:\s*)+/u,
    ''
  ) ||
  root ||
  title;

/**
 * Attach the overflow tooltip to the original control so focus and clicks
 * keep working. Composite controls mark their shrinking parts with .truncate.
 * @param {{text:string, original?:string, detail?:string, composite?:boolean, children:import('preact').VNode<any>}} props - Visible value, stored title, control description and trigger
 * @returns {Markup} Single-line trigger and its tooltip
 */
export const TruncatedText = ({
  text,
  original,
  detail,
  composite,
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
    /** Recheck after a column resize or a live update. */
    const measure = () =>
      setCut(parts.some(part => part.scrollWidth > part.clientWidth));
    const observer = new ResizeObserver(measure);
    parts.forEach(part => observer.observe(part));
    measure();
    return () => observer.disconnect();
  }, [text, composite]);
  const changed = original && original !== text;
  let content = /** @type {Markup} */ (detail);
  if (changed) {
    content = html`${text}<br />Full title:
      ${original}${detail && html`<br />${detail}`}`;
  } else if (cut && !detail?.includes(text)) {
    content = detail ? html`${text}<br />${detail}` : text;
  }
  const interactive = children.type === 'a' || children.type === 'button';
  const trigger = cloneElement(children, {
    ref,
    ...(!composite && {
      class: `single-value truncate ${children.props.class ?? ''}`,
    }),
    ...(!interactive && { tabIndex: content ? 0 : undefined }),
  });
  return html`<${Tooltip}
    content=${content}
    description=${children.props['aria-description'] ? null : (detail ?? null)}
    toggleOnClick=${!interactive}
    >${trigger}<//
  >`;
};

/**
 * A job link with the stored title available even when prefixes were removed.
 * @param {{job:any, href:string, class?:string, description?:string}} props - Job and destination
 * @returns {Markup} Job link
 */
export const JobTitle = ({ job, href, class: extra, description }) => {
  const original = job.title ?? job.id;
  const text = workTitle(original, job.autopilot?.rootTitle);
  return html`<${TruncatedText}
    text=${text}
    original=${original}
    detail=${description ?? (job.state ? [job.state, job.provider, job.relations?.[0]?.type, job.createdAt && new Date(job.createdAt).toLocaleString()].filter(Boolean).join(' · ') : undefined)}
    ><a aria-description=${description} class=${extra} href=${href}
      >${text}</a
    ><//
  >`;
};
