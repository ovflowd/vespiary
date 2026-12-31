import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { Modal } from '../../components/dialog.mjs';
import { Markdown } from '../../components/markdown.mjs';
import { diffLanguage } from '../../components/markdown/code.mjs';
import { SkeletonText } from '../../components/skeleton.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { api } from '../../lib/api.mjs';
import { RESULT_SUMMARY_CHARS } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @param {string} jobId - The job
 * @param {AbortSignal} signal - Cancels the request
 * @returns {Promise<string>} The full report
 */
export const readJobReport = (jobId, signal) =>
  api.get(`/jobs/${encodeURIComponent(jobId)}/result`, { signal });

/**
 * @param {string} text - What to show as it is
 * @param {string} [language] - Its language
 * @returns {string} A code block that the text cannot close early
 */
const fence = (text, language = '') => {
  const runs = text.match(/`{3,}/g) ?? [];
  const marks = '`'.repeat(Math.max(3, ...runs.map(run => run.length + 1)));
  return `${marks}${language}\n${text}\n${marks}`;
};

/**
 * Keeps a raw diff's line breaks so Markdown can highlight it.
 * @param {string} source - The job report
 * @returns {string | null} Fenced diff, if recognized
 */
export const fencedDiff = source =>
  diffLanguage(source) ? fence(source, 'diff') : null;

/**
 * Keep the line breaks of raw diffs and structured data in job reports.
 *
 * @param {string} source - The report, or the start of one
 * @returns {string} The report as Markdown
 */
export const readable = source => {
  const diff = fencedDiff(source);
  if (diff) {
    return diff;
  }
  if (!/^\s*(\{\s*"|\[\s*["{[])/.test(source)) {
    return source;
  }
  try {
    const value = JSON.parse(source);
    return Array.isArray(value) && value.every(item => typeof item === 'string')
      ? value.map(item => fence(item)).join('\n\n')
      : fence(JSON.stringify(value, null, 2), 'json');
  } catch {
    // A cut preview does not parse.
    return fence(source);
  }
};

/**
 * @param {{ jobId: string, close: () => void }} props - The open report
 * @returns {Markup} The modal with the complete job report
 */
function ReportDialog({ jobId, close }) {
  const report = useResource(signal => readJobReport(jobId, signal), [jobId]);
  let content = html`<${FormError} message="Could not load the report." />`;
  if (report.loading) {
    content = html`<${SkeletonText} label="Loading report" />`;
  } else if (report.data) {
    content = html`<div
      class="job-report-scroll"
      role="region"
      aria-label="Report text"
      tabindex="0"
    >
      <${Markdown} source=${readable(report.data)} allBlocks />
    </div>`;
  }
  return html`<${Modal} open size="lg" title="Job report" onClose=${close}>
    ${content}
  <//>`;
}

/**
 * A report preview, with a way to read beyond the stored summary.
 * @param {{ jobId: string, summary: string }} props - The job and its preview
 * @returns {Markup} The report excerpt and a control for opening the full
 * report
 */
export function JobReport({ jobId, summary }) {
  const [open, setOpen] = useState(false);
  const cut = summary.length > RESULT_SUMMARY_CHARS;
  const prefix = summary.slice(0, RESULT_SUMMARY_CHARS);
  const text =
    cut && /\S/.test(summary.charAt(RESULT_SUMMARY_CHARS))
      ? prefix.replace(/\S+$/, '').trimEnd()
      : prefix.trimEnd();

  // Before the button: a card zeroes its last child's bottom margin, which
  // would pin the dialog to the bottom of the window.
  return html`<hr />
    <${Markdown} class="small" source=${readable(cut ? `${text}…` : text)} />
    ${open && html`<${ReportDialog} jobId=${jobId} close=${() => setOpen(false)} />`}
    ${
      cut &&
      html`<div class="job-report-more">
        <${ActionButton}
          class="small"
          opensDialog
          onClick=${() => setOpen(true)}
        >
          Read full report
        <//>
      </div>`
    }`;
}
