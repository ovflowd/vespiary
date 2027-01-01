import { safeHref } from '../../components/markdown/urls.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { html } from '../../lib/html.mjs';
import { usePeople } from '../../lib/people.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { me } from './task-rights.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * What a task says under its title: why it waits, who does it, its issue and
 * its jobs.
 *
 * @param {{ task: any, onJobs: () => void }} props - The task, and how to list
 * its jobs
 * @returns {Markup} The line
 */
export const TaskMeta = ({
  task: { title, reason, personId, issue, workId, fromIssue },
  onJobs,
}) => {
  const people = usePeople(Boolean(personId));
  const who =
    personId === me() ? 'You' : (people?.get(personId)?.name ?? 'A person');

  return html`<div class="queue-job-meta small muted">
    ${fromIssue && html`<${Badge}>From issue<//>`}
    ${reason && html`<span>${reason}</span>`}
    ${personId && html`<span>${who} ${who === 'You' ? 'do' : 'does'} it</span>`}
    ${
      issue &&
      html`<a
        href=${safeHref(issue.url)}
        target="_blank"
        rel="noopener noreferrer"
        >Issue #${issue.key}</a
      >`
    }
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
