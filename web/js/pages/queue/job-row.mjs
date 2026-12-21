import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { AutopilotBadge, loopLabel } from '../../components/autopilot.mjs';
import { CiChip } from '../../components/ci.mjs';
import { JobActions } from '../../components/job-actions.mjs';
import { PriorityBadge } from '../../components/job-priority.mjs';
import { MergeBadge } from '../../components/merge-badge.mjs';
import { JobModelButton } from '../../components/model-picker.mjs';
import { ProjectLink } from '../../components/project-link.mjs';
import { IssueLinks } from '../../components/reference-chip.mjs';
import { Lineage } from '../../components/relations.mjs';
import { JobTitle } from '../../components/truncated-text.mjs';
import { Badge, StateBadge, Time } from '../../components/ui.mjs';
import { attemptLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { PushBadge } from './push-badge.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Measure the badges at their natural width even while the summary is shown.
 * @param {{labels:string[],children:Markup}} props - Status labels and badges
 * @returns {Markup} Badges or their count
 */
const JobChips = ({ labels, children }) => {
  const ref = useRef(/** @type {HTMLElement|null} */ (null));
  const [collapsed, setCollapsed] = useState(false);
  useLayoutEffect(() => {
    const chips = ref.current;
    const line = chips?.closest('.job-line');
    if (!chips || !line) {
      return undefined;
    }
    const observer = new ResizeObserver(() => {
      const reserve = 7 * Number.parseFloat(getComputedStyle(line).fontSize);
      setCollapsed(chips.offsetWidth + reserve > line.clientWidth);
    });
    observer.observe(chips);
    observer.observe(line);
    return () => observer.disconnect();
  }, []);
  return html`<span class="job-status" data-collapsed=${collapsed}>
    <span ref=${ref} class="job-chips">${children}</span>
    ${collapsed ? html`<${Badge} plain=${true} detail=${labels.join(' · ')}>+${labels.length}<//>` : null}
  </span>`;
};

/**
 * Keep every status available when the title column is too small for badges.
 * @param {{job:any}} props - Current work
 * @returns {Markup} Single line of work and status
 */
const JobLine = ({ job }) => {
  const attempt = attemptLabel(job);
  const { relation, review } = legacyLabels(job);
  const labels = [
    job.autopilot && loopLabel(job.autopilot),
    relation,
    review && 'review',
    job.priority ? `Priority ${job.priority}` : '',
    attempt,
  ].filter(Boolean);
  return html`<div class="job-line">
      <${JobTitle} job=${job} href=${href(jobPath(job.id))} />
      ${
        labels.length
          ? html`<${JobChips} labels=${labels}>
              <${AutopilotBadge} job=${job} />
              ${relation && html`<${Badge} plain=${true}>${relation}<//>`}
              ${review ? html`<${Badge} tone="info" plain=${true}>Review<//>` : null}
              ${job.priority ? html`<${PriorityBadge} priority=${job.priority} />` : null}
              ${attempt ? html`<span class="muted small">${attempt}</span>` : null}
            <//>`
          : null
      }
    </div>
    <${Lineage} job=${job} />`;
};

/**
 * @typedef {object} JobRowProps
 * @property {any} job - The job
 * @property {boolean} active - Whether the active view is shown (else the
 * history)
 * @property {import('../../components/project-link.mjs').Project} [project] - The job's project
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
  html`<tr class="job-row">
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
    <td class="job-title nowrap"><${JobLine} job=${job} /></td>
    <td class="job-project">
      <${ProjectLink} project=${project} fallback=${job.projectId} />
    </td>
    <td class="nowrap">
      <${StateBadge} state=${job.state} />
      <${MergeBadge} job=${job} /><${CiChip} ci=${job.ci} />
      ${job.reviewStopped ? html`<div class="muted small">Review series stopped by owner</div>` : null}
      <${PushBadge}
        reason=${job.pushError ?? (job.pushSkipped ? 'Project keeps job branches local.' : null)}
      />
    </td>
    <td><${IssueLinks} links=${job.links} /></td>
    <td class="small job-agent">
      <${JobModelButton} key=${job.id} job=${job} reload=${reload} />
    </td>
    <td class="small nowrap">
      <${Time} at=${active ? job.createdAt : job.finishedAt} />
    </td>
    <td class="actions-cell">
      <${JobActions}
        job=${job}
        reload=${reload}
        project=${project?.name ?? job.projectId}
      />
    </td>
  </tr>`;

/** @param {any} job - Job from an older server */
function legacyLabels(job) {
  const child = job.parentId && job.kind !== 'review' ? 'child' : '';
  const legacy = job.metadata?.rerunOf ? 'rerun' : child;
  const relation = job.relations?.length ? '' : legacy;
  const review = job.kind === 'review' && !job.relations?.length;
  return { relation, review };
}
