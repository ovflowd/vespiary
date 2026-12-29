import { ago, dateTime, shortAgo } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { useTick } from '../../lib/use-poll.mjs';
import { Icon } from '../icons.mjs';
import { Tooltip } from '../tooltip.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * A moment as relative time that stays current, with the exact time as tooltip.
 *
 * @param {{ at: number | null | undefined, title?: string, exact?:boolean, compact?:boolean, event?:string, detail?:string }} props - Milliseconds since the
 * epoch and an optional more specific tooltip
 * @returns {Markup} A time element, "never", or "unknown date" for one that
 * JavaScript cannot hold, such as an author date Git accepts
 */
export const Time = ({ at, title, exact, compact, event, detail }) => {
  useTick();

  if (at === null || at === undefined) {
    return html`<span class="muted">never</span>`;
  }

  const date = new Date(at);
  if (Number.isNaN(date.getTime())) {
    return html`<span class="muted">unknown date</span>`;
  }

  if (event) {
    const when = `${event} · ${dateTime(at)}`;
    return html`<${Tooltip}
      content=${detail ? html`${when}<br />${detail}` : when}
      focusable
      ><time class="row-time" datetime=${date.toISOString()} tabindex="0"
        ><${Icon} name="clock" />${shortAgo(at)}</time
      ><//
    >`;
  }

  return html`<${Tooltip} content=${title ?? dateTime(at)}
    ><time datetime=${date.toISOString()}
      >${exact ? dateTime(at) : ago(at, compact)}</time
    ><//
  >`;
};
