import { CopyButton } from '../../components/buttons.mjs';
import { CiChip, RefreshCi } from '../../components/ci.mjs';
import { Disclosure } from '../../components/disclosure.mjs';
import { Markdown } from '../../components/markdown.mjs';
import { MergeBadge } from '../../components/merge-badge.mjs';
import { JobModelButton } from '../../components/model-picker.mjs';
import { IssueLinks } from '../../components/reference-chip.mjs';
import { Lineage, StackPill } from '../../components/relations.mjs';
import { StateBadge } from '../../components/ui.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The job page's header: its title, then one line with the way back to the
 * Queue and the job's id to copy on the left, and its state and actions on the
 * right.
 *
 * @param {{ job: any, reload?:()=>void, children?: Markup }} props - The job, and its actions
 * @returns {Markup} The header
 */
export const JobHeader = ({ job, reload, children }) =>
  html`<header class="page-header job-header">
    <h1 id="page-title" tabindex="-1">${job.title}</h1>
    <${Lineage} job=${job} header />
    <div class="job-header-bar">
      <nav class="breadcrumb" aria-label="Breadcrumb">
        <a href=${href('/queue')}>Queue</a>
        <span class="breadcrumb-sep" aria-hidden="true">›</span>
        <span class="id-chip" aria-current="page">
          <code>${job.id}</code>
          <${CopyButton} text=${job.id} compact=${true} label="Copy job id" />
        </span>
      </nav>
      <div class="job-header-actions control-row" data-size="small">
        <${JobModelButton} key=${job.id} job=${job} reload=${reload} />
        <${StateBadge} state=${job.state} />
        <${StackPill} job=${job} /><${MergeBadge} job=${job} />
        <${CiChip} ci=${job.ci} />
        ${(job.ci || job.ciRefresh) && html`<${RefreshCi} project=${job.projectId} jobId=${job.id} />`}
        ${children}
      </div>
    </div>
    <${IssueLinks} links=${job.links} />
  </header>`;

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
