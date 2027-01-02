import { IntegrationIcon } from '../../components/integration-icon.mjs';
import { safeHref } from '../../components/markdown/urls.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { html } from '../../lib/html.mjs';
import { usePeople } from '../../lib/people.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { me } from './task-rights.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @param {{ task: any }} props - A task or an issue from the picker
 * @returns {Markup} Its verified issue link, or just the number on older servers
 */
export const IssueLink = ({ task }) => {
  const link = task?.issueLink;
  const address = link && safeHref(link.url);
  if (!address) {
    const key = task?.issue?.key ?? task?.linked?.key ?? task?.key;
    return key ? `#${key}` : null;
  }

  return html`<a
    class="task-issue-link small"
    href=${address}
    target="_blank"
    rel="noopener noreferrer"
    aria-label=${`Open issue #${link.key} of ${link.project} on ${link.label} (new tab)`}
    ><${IntegrationIcon} kind=${link.mark} size="small" />#${link.key}</a
  >`;
};

/**
 * What a task says under its title: why it waits, who does it, its issue and
 * its jobs.
 *
 * @param {{ hidden?:string[],task: any, onJobs: () => void }} props - The task, and how to list
 * its jobs
 * @returns {Markup} The line
 */
export const TaskMeta = ({ task, hidden = [], onJobs }) => {
  const { title, reason, personId, workId, fromIssue, goalName } = task;
  const people = usePeople(Boolean(personId));
  const who =
    personId === me() ? 'You' : (people?.get(personId)?.name ?? 'A person');

  /** @param {string} field - Display preference
   * @param {unknown} value - Available detail
   * @returns {boolean} Whether to show it */
  const visible = (field, value) => !hidden.includes(field) && Boolean(value);
  return html`<div class="queue-job-meta small muted">
    ${visible('Goal', goalName) && html`<span class="truncate">Goal: ${goalName}</span>`}
    ${visible('Issue', fromIssue) && html`<${Badge}>From issue<//>`}
    ${reason && html`<span>${reason}</span>`}
    ${visible('Person', personId) && html`<span>${who} ${who === 'You' ? 'do' : 'does'} it</span>`}
    ${!hidden.includes('Issue') && html`<${IssueLink} task=${task} />`}
    ${
      !hidden.includes('Jobs') &&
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
