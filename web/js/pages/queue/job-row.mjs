import { CiChip } from '../../components/ci.mjs';
import { JobActions } from '../../components/job-actions.mjs';
import { PriorityBadge } from '../../components/job-priority.mjs';
import { MergeBadge } from '../../components/merge-badge.mjs';
import { Badge, StateBadge, Time } from '../../components/ui.mjs';
import { attemptLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { PushBadge } from './push-badge.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Title, review and priority badges and attempt of a job.
 *
 * @param {{ job: any }} props - The job
 * @returns {Markup} The cell content
 */
const JobTitle = ({ job }) => {
  const attempt = attemptLabel(job);

  return html`<a href=${href(jobPath(job.id))}>${job.title}</a>
    ${job.kind === 'review' ? html` <${Badge} tone="info" plain=${true}>review<//>` : null}
    ${job.priority ? html` <${PriorityBadge} priority=${job.priority} />` : null}
    ${attempt ? html`<div class="muted small">${attempt}</div>` : null}`;
};

/**
 * @typedef {object} JobRowProps
 * @property {any} job - The job
 * @property {boolean} active - Whether the active view is shown (else the
 * history)
 * @property {string} project - Name of the job's project
 * @property {() => void} reload - Reloads the jobs
 * @property {boolean} [selected] - Whether the job is picked (history only)
 * @property {(id: string, on: boolean) => void} [onSelect] - Picks or drops
 * the job; the row has a checkbox only with it
 */

/**
 * One job in the queue table.
 *
 * @param {JobRowProps} props - The job, the view, its project's name, a
 * reload, and its selection
 * @returns {Markup} The table row
 */
export const JobRow = ({ job, active, project, reload, selected, onSelect }) =>
  html`<tr>
    ${
      onSelect
        ? html`<td class="select-cell">
            <input
              type="checkbox"
              checked=${selected}
              aria-label=${`Select ${job.title}`}
              onChange=${(/** @type {any} */ event) => onSelect(job.id, event.currentTarget.checked)}
            />
          </td>`
        : null
    }
    ${active ? html`<td class="num">${job.position ?? ''}</td>` : null}
    <td><${JobTitle} job=${job} /></td>
    <td>${project}</td>
    <td>
      <${StateBadge} state=${job.state} />
      <${MergeBadge} job=${job} /><${CiChip} ci=${job.ci} />
      <${PushBadge}
        reason=${job.pushError ?? (job.pushSkipped ? 'Project keeps job branches local.' : null)}
      />
    </td>
    <td class="small">
      ${job.provider}
      <div>
        <${Badge} plain=${true}
          >${[job.metadata?.model ?? job.model ?? 'Provider default', job.effort].filter(Boolean).join(' · ')}<//
        >
      </div>
      ${typeof job.metadata?.fallback?.reason === 'string' ? html`<div>${job.metadata.fallback.reason}</div>` : null}
    </td>
    <td class="small nowrap">
      <${Time} at=${active ? job.createdAt : job.finishedAt} />
    </td>
    <td class="actions-cell">
      <${JobActions} job=${job} reload=${reload} project=${project} />
    </td>
  </tr>`;
