import { toChildArray } from 'preact';

import { sentenceCase } from '../../lib/format.mjs';
import { classes, html } from '../../lib/html.mjs';
import { Icon } from '../icons.mjs';
import { Tooltip, useTruncated } from '../tooltip.mjs';

/** @import { Markup, Tone } from '../../types.d.ts' */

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
 * label. One that warns also takes a Tab stop, so the keyboard shows why too,
 * and `focusable` gives one to a detail that is nowhere else.
 * An `icon` takes the dot's place, so a state reads without its colour.
 *
 * @param
 * {{ tone?: Tone, plain?: boolean, focusable?: boolean, icon?: string, children: Markup, detail?: Markup, title?: string }}
 * props - Tone, `plain` for an outline, an icon, text, the detail and an optional hint
 * @returns {Markup} The badge
 */
export const Badge = ({
  tone = 'neutral',
  plain,
  focusable,
  icon,
  children,
  detail,
  title,
}) => {
  const names = classes('badge', tone, plain && 'plain', icon && 'iconic');
  const label = plain ? children : stateLabel(children);
  const content = icon ? html`<${Icon} name=${icon} />${label}` : label;
  if (detail) {
    const stops = focusable || tone === 'warn' || tone === 'danger';
    return html`<${Tooltip}
      content=${detail}
      description=${null}
      focusable=${stops}
    >
      <span class=${`${names} explained`} tabindex=${stops ? 0 : undefined}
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

/** @param {string} severity - Alert or notification severity
 * @returns {Tone} Shared badge tone */
export function severityTone(severity) {
  switch (severity) {
    case 'critical':
    case 'error':
      return 'danger';
    case 'warning':
      return 'warn';
    case 'success':
      return 'ok';
    default:
      return 'info';
  }
}
