import { ReviewChip } from '../../components/autopilot.mjs';
import { CopyButton } from '../../components/buttons/copy-button.mjs';
import { CiChip, RefreshCi } from '../../components/ci.mjs';
import { Disclosure } from '../../components/disclosure.mjs';
import { Markdown } from '../../components/markdown.mjs';
import { MergeBadge } from '../../components/merge-badge.mjs';
import { JobModelButton } from '../../components/model-picker.mjs';
import { IssueLinks } from '../../components/reference-chip.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import { workTitle } from '../../components/truncated-text.mjs';
import { StateBadge } from '../../components/ui/state-badge.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { PushBadge } from '../queue/push-badge.mjs';
import { retryPlan } from '../queue/retry-plan.mjs';
import { HeaderParents } from './header-parents.mjs';
import { JobTask } from './task-link.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The job's navigation, title, parents and actions. What the job is comes
 * before what can be done with it.
 *
 * @param {{ job: any, titleId?: string, reload?:()=>void, children?: Markup }} props - The job, and its actions
 * @returns {Markup} The header
 */
export const JobHeader = ({
  job,
  titleId = 'page-title',
  reload,
  children,
}) => {
  const title = workTitle(job.title ?? job.id);
  const shortened = title !== job.title;
  return html`<header class="page-header job-header">
    <nav class="breadcrumb" aria-label="Breadcrumb">
      <a href=${href('/queue')}>Queue</a>
      <span class="breadcrumb-sep" aria-hidden="true">›</span>
      <span class="id-chip" aria-current="page">
        <code>${job.id}</code>
        <${CopyButton} text=${job.id} compact=${true} label="Copy job id" />
      </span>
    </nav>
    <${Tooltip} content=${shortened ? job.title : undefined}>
      <h1 id=${titleId} tabindex="-1">${title}</h1>
    <//>
    <${HeaderParents} key=${job.id} job=${job} />
    ${retryPlan(job.retryPlan)}
    <div class="job-header-actions control-row" data-size="small">
      <${JobModelButton} key=${job.id} job=${job} reload=${reload} />
      <${StateBadge} state=${job.state} startedAt=${job.startedAt} />
      <${PushBadge} job=${job} />
      <${MergeBadge} job=${job} />
      <${CiChip} ci=${job.ci} />
      <${ReviewChip} job=${job} />
      ${(job.ci || job.ciRefresh) && html`<${RefreshCi} project=${job.projectId} jobId=${job.id} />`}
      ${children}
    </div>
    <${IssueLinks} links=${job.links} />
    <${JobTask} job=${job} />
  </header>`;
};

/**
 * The first line of a prompt that has text, for the collapsed prompt card.
 *
 * @param {string | null | undefined} prompt - The prompt
 * @returns {string} The line, or empty
 */
export const firstLine = prompt =>
  (prompt ?? '')
    .split('\n')
    .map(line => line.trim())
    .find(Boolean) ?? '';

/**
 * The job's prompt, collapsed to its first line until opened.
 *
 * @param {{ prompt: string }} props - The prompt
 * @returns {Markup} The card
 */
export const PromptCard = ({ prompt }) =>
  html`<${Disclosure} card label="Prompt" preview=${firstLine(prompt)}>
    <${Markdown} source=${prompt} lazy />
    <${CopyButton} text=${prompt} label="Copy prompt" />
  <//>`;
