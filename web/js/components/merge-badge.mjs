import { html } from '../lib/html.mjs';
import { mergeBadge } from '../lib/merge-queue.mjs';
import { Badge } from './ui.mjs';

/** @param {{job:any}} props - Work with its queue entry */
export const MergeBadge = ({ job }) => {
  const badge = job.state === 'succeeded' && mergeBadge(job.merge);
  return badge
    ? html`<a href=${badge.link} title=${badge.title}
        ><${Badge} plain=${true}>${badge.label}<//></a
      >`
    : null;
};
