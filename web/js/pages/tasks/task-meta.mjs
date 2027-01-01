import { safeHref } from '../../components/markdown/urls.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { html } from '../../lib/html.mjs';
import { usePeople } from '../../lib/people.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { me } from './task-rights.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @param {{ issue: { key: string, url: string } }} props - The issue of a task
 * @returns {Markup} A link to it on the Git host
 */
export const IssueLink = ({ issue: { key, url } }) =>
  html`<a href=${safeHref(url)} target="_blank" rel="noopener noreferrer"
    >Issue #${key}</a
  >`;

/**
 * What a task says under its title: why it waits, who does it, its issue and
 * its jobs.
 *
 * @param {{ task: any, onJobs: () => void }} props - The task, and how to list
 * its jobs
 * @returns {Markup} The line
 */
export const TaskMeta = ({
  task: { title, reason, personId, issue, workId, fromIssue, goalName },
  onJobs,
}) => {
  const people = usePeople(Boolean(personId));
  const who =
    personId === me() ? 'You' : (people?.get(personId)?.name ?? 'A person');

  return html`<div class="queue-job-meta small muted">
    ${goalName && html`<span class="truncate">Goal: ${goalName}</span>`}
    ${fromIssue && html`<${Badge}>From issue<//>`}
    ${reason && html`<span>${reason}</span>`}
    ${personId && html`<span>${who} ${who === 'You' ? 'do' : 'does'} it</span>`}
    ${issue && html`<${IssueLink} issue=${issue} />`}
    ${
      workId &&
      html`<a href=${href(jobPath(workId))}>Open job</a>
        <button
          type="button"
          class="link-button"
          aria-label=${`All jobs of ${title}`}
          onClick=${onJobs}
        >
          All jobs
        </button>`
    }
  </div>`;
};
