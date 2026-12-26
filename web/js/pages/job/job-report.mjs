import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { Modal } from '../../components/dialog.mjs';
import { Markdown } from '../../components/markdown.mjs';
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
      <${Markdown} source=${report.data} allBlocks />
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
    <${Markdown} class="small" source=${cut ? `${text}…` : text} />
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
