import { html } from '../lib/html.mjs';
import { mergeBadge } from '../lib/merge-queue.mjs';
import { Tooltip } from './tooltip.mjs';
import { Badge } from './ui.mjs';

/** @param {{job:any}} props - Work with its queue entry */
export const MergeBadge = ({ job }) => {
  const badge = job.state === 'succeeded' && mergeBadge(job.merge);
  return badge
    ? html`<${Tooltip} content=${badge.title} toggleOnClick=${false}
        ><a href=${badge.link}><${Badge} plain=${true}>${badge.label}<//></a><//
      >`
    : null;
};
