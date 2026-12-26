import { html } from '../lib/html.mjs';
import { mergeBadge, queueCounts } from '../lib/merge-queue.mjs';
import { useMergeQueue } from '../lib/queue-resource.mjs';
import { Icon } from './icons.mjs';
import { Tooltip } from './tooltip.mjs';
import { Badge } from './ui/badge.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * @param {{job:any}} props - Work with its queue entry
 * @returns {Markup} Markup for the tooltip, or no content when hidden.
 */
export const MergeBadge = ({ job }) => {
  const badge = job.state === 'succeeded' && mergeBadge(job.merge);
  return badge
    ? html`<${Tooltip} content=${badge.title} toggleOnClick=${false}
        ><a href=${badge.link}><${Badge} plain=${true}>${badge.label}<//></a><//
      >`
    : null;
};

/**
 * The sidebar's merge indicator: how many wait, or a dot when only failures
 * remain.
 *
 * @returns {Markup} The badge, if there is anything
 */
export const MergeCount = () => {
  const { waiting, tone, mergeText } = queueCounts({}, useMergeQueue().data);
  if (!mergeText) {
    return null;
  }
  return html`<span
    class=${waiting ? 'count icon-count merge-count' : 'merge-dot'}
    data-tone=${tone}
    role="img"
    aria-label=${mergeText}
    >${waiting ? html`<${Icon} name="git-merge" />${waiting}` : null}</span
  >`;
};
