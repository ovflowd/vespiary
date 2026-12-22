import { AutopilotBadge } from '../../components/autopilot.mjs';
import { CiChip } from '../../components/ci.mjs';
import { Icon } from '../../components/icons.mjs';
import { JobActions } from '../../components/job-actions.mjs';
import { MergeBadge } from '../../components/merge-badge.mjs';
import { JobModelButton } from '../../components/model-picker.mjs';
import { ProjectLink } from '../../components/project-link.mjs';
import { IssueLinks } from '../../components/reference-chip.mjs';
import { names, RelationBadge } from '../../components/relations.mjs';
import { Toggletip, Tooltip } from '../../components/tooltip.mjs';
import { JobTitle } from '../../components/truncated-text.mjs';
import { StateBadge, Time } from '../../components/ui.mjs';
import { STOPPED_STATES } from '../../lib/constants.mjs';
import { attemptLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { PushBadge } from './push-badge.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @param {any} job - Current work */
const jobRelations = job => {
  const relations = [
    ...new Map(
      (job.relations ?? []).map((/** @type {any} */ edge) => [
        JSON.stringify([edge.type, edge.id]),
        edge,
      ])
    ).values(),
  ];
  const primary =
    relations.find(edge => !['references', 'dependsOn'].includes(edge.type)) ??
    relations.find(edge => edge.type === 'dependsOn') ??
    relations[0];
  const extras = relations.filter(edge => edge !== primary);
  const more = extras.length + Number(Boolean(job.autopilot));
  const { relation, review } = legacyLabels(job);
  if (!primary && !more && !relation && !review) {
    return null;
  }
  const round = job.metadata?.reviewRound;
  /** @param {any} edge - Relation from this job */
  const label = edge =>
    `${names[edge.type]}${round > 0 && ['fixOf', 'reviewOf'].includes(edge.type) ? ` round ${round}` : ''}`;

  return html`${
    primary
      ? html`<${RelationBadge}
          compact
          edge=${primary}
          label=${label(primary)}
        />`
      : relation || (review ? 'Review' : '')
  }
  ${
    more > 0 &&
    html`<${Toggletip}
      label=${`Show ${more} more job details`}
      icon=${`+${more}`}
      triggerClass="queue-job-more"
    >
      ${primary && html`<div><${RelationBadge} edge=${primary} label=${label(primary)} /> <a href=${href(jobPath(primary.id))}>${primary.title}</a></div>`}
      ${extras.map(edge => html`<div><${RelationBadge} edge=${edge} label=${label(edge)} /> <a href=${href(jobPath(edge.id))}>${edge.title}</a></div>`)}
      <${AutopilotBadge} job=${job} />
    <//>`
  }`;
};

/** @param {{job:any}} props - Current work */
const JobLine = ({ job }) => {
  const relations = jobRelations(job);
  const attempt = STOPPED_STATES.includes(job.state)
    ? job.attempts
    : job.attempts + 1;
  return html`<div class="job-line">
      <${JobTitle} job=${job} href=${href(jobPath(job.id))} />
    </div>
    ${
      relations || job.priority || attempt > 1
        ? html`<div class="queue-job-meta small muted">
            ${relations}
            ${
              job.priority
                ? html`<${Tooltip}
                    content=${`Priority ${job.priority}. Higher runs first.`}
                  >
                    <span tabindex="0"
                      ><${Icon} name="flag" />
                      ${job.priority > 0 ? 'high' : 'low'}</span
                    >
                  <//>`
                : null
            }
            ${
              attempt > 1 &&
              html`<${Tooltip} content=${attemptLabel(job)}>
                <span tabindex="0">${`${attempt}/${job.maxAttempts}`}</span>
              <//>`
            }
          </div>`
        : null
    }`;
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
