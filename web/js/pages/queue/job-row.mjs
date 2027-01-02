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
import { StateBadge } from '../../components/ui/state-badge.mjs';
import { Time } from '../../components/ui/time.mjs';
import { STOPPED_STATES } from '../../lib/constants.mjs';
import { attemptLabel, plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { afterRow } from '../../lib/list-focus.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { selectionCheckbox } from '../../lib/selection-checkbox.mjs';
import { JobMore } from './job-more.mjs';
import { PushBadge } from './push-badge.mjs';
import { retryPlan } from './retry-plan.mjs';

/** @import { Project } from '../../components/project-link.mjs' */
/** @import { Markup } from '../../types.d.ts' */

/**
 * @param {any} job - Current work
 * @returns {Markup} Relationship badges or legacy review labels, when present
 */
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
  /**
   * @param {any} edge - Relation from this job
   * @returns {string} The relation label with its review round where applicable
   */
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
      <${JobMore} job=${job} relations=${primary ? [primary, ...extras] : []} />
    <//>`
  }`;
};

/** Only worth a place in the row when it is not where most work goes.
 * @param {any} job - Current work
 * @param {Project} [project] - Its project
 * @returns {string | null} The branch the job starts from, unless it is the
 * project's default or a commit
 */
const otherBase = ({ baseRef }, project) =>
  baseRef &&
  baseRef !== project?.defaultBranch &&
  !/^[a-f\d]{40,64}$/i.test(baseRef)
    ? baseRef
    : null;

/**
 * @param {{job:any,project?:Project}} props - Current work
 * @returns {Markup} The job title, relationship, and priority indicators
 */
const JobLine = ({ job, project }) => {
  const base = otherBase(job, project);
  const relations = jobRelations(job);
  const cpu = job.metadata?.cpu;
  const attempt = STOPPED_STATES.includes(job.state)
    ? job.attempts
    : job.attempts + 1;
  return html`<div class="job-line">
      <${JobTitle} job=${job} href=${href(jobPath(job.id))} />
    </div>
    ${retryPlan(job.retryPlan)}
    ${
      relations || base || job.priority || attempt > 1 || cpu
        ? html`<div class="queue-job-meta small muted">
            ${relations} ${base && html`<span>from ${base}</span>`}
            ${cpu && html`<${Tooltip} content="Requested CPU settings. Older nodes may ignore them. See job details for measured limits."><span>${typeof cpu.cores === 'number' ? `${plural(cpu.cores, 'core')} requested` : 'CPU affinity requested'}</span><//>`}
            ${
              job.priority
                ? html`<${Tooltip}
                    content=${`Priority ${job.priority}. Larger numbers run first.`}
                  >
                    <span
                      ><${Icon}
                        name="flag"
                      />${job.priority > 0 ? 'High' : 'Low'}</span
                    >
                  <//>`
                : null
            }
            ${
              attempt > 1 &&
              html`<${Tooltip} content=${attemptLabel(job)}>
                <span>${`${attempt}/${job.maxAttempts}`}</span>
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
 * @property {boolean} [linked] - Whether any listed job has an issue
 * @property {Project} [project] - The job's project
 * @property {() => void} reload - Reloads the jobs
 * @property {string[]} [order] - Visible jobs
 * @property {boolean} [selected] - Whether the job is picked (history only)
 * @property {(id: string, on: boolean,order:string[], shift:boolean) => void} [onSelect] - Picks or drops
 * the job; the row has a checkbox only with it
 */

/**
 * One job in the queue table.
 *
 * @param {JobRowProps} props - The job, the view, its project's name, a
 * reload, and its selection
 * @returns {Markup} The table row
 */
export const JobRow = ({
  job,
  active,
  linked,
  project,
  reload,
  order = [],
  selected,
  onSelect,
}) =>
  html`<tr class="job-row" data-row=${job.id}>
    ${
      onSelect
        ? html`<td class="select-cell">
            ${selectionCheckbox({
              label: `Select ${job.title}`,
              checked: selected,
              /**
               * Update selection for this job.
               * @param {MouseEvent & {currentTarget: HTMLInputElement}} event - Native change event
               * @returns {void} No value
               */
              onChange: event =>
                onSelect(
                  job.id,
                  event.currentTarget.checked,
                  order,
                  event.shiftKey
                ),
            })}
          </td>`
        : null
    }
    ${active ? html`<td class="num">${job.position ?? ''}</td>` : null}
    <td class="job-title nowrap">
      <${JobLine} job=${job} project=${project} />
    </td>
    <td class="job-project">
      <${ProjectLink} project=${project} fallback=${job.projectId} />
    </td>
    <td class="job-state nowrap">
      <${StateBadge} state=${job.state} startedAt=${job.startedAt} />
      <div class="job-notes">
        <${MergeBadge} job=${job} /><${CiChip} ci=${job.ci} />
        ${job.reviewStopped ? html`<div class="muted small">Review series stopped by owner</div>` : null}
        <${PushBadge} job=${job} />
      </div>
    </td>
    ${linked ? html`<td class="job-issues"><${IssueLinks} links=${job.links} /></td>` : null}
    <td class="small job-agent">
      <${JobModelButton} key=${job.id} job=${job} reload=${reload} />
    </td>
    <td class="job-time small nowrap">
      <${Time} at=${active ? job.createdAt : job.finishedAt} compact />
    </td>
    <td class="actions-cell">
      <${JobActions}
        job=${job}
        beforeRemoval=${() => afterRow('.job-row', job.id, '.actions-cell button')}
        reload=${reload}
        project=${project?.name ?? job.projectId}
      />
    </td>
  </tr>`;

/**
 * @param {any} job - Job from an older server
 * @returns {{ relation: string; review: boolean }} Legacy relationship and
 * review indicators derived from the title
 */
function legacyLabels(job) {
  const child = job.parentId && job.kind !== 'review' ? 'child' : '';
  const legacy = job.metadata?.rerunOf ? 'rerun' : child;
  const relation = job.relations?.length ? '' : legacy;
  const review = job.kind === 'review' && !job.relations?.length;
  return { relation, review };
}
