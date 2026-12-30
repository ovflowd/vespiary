import { useState } from 'preact/hooks';

import { JobCheckNotes } from '../../components/check-history.mjs';
import { Disclosure } from '../../components/disclosure.mjs';
import { Notice } from '../../components/notice.mjs';
import { StartFailure } from '../../components/terms.mjs';
import { gateFailureSummary } from '../../lib/gate-failure.mjs';
import { html } from '../../lib/html.mjs';
import { LogView } from './log-view.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @param {{job: any}} props - The job with a failed attempt
 * @returns {Markup} The job's last error and details, or null when there is no
 * error
 */
export const JobError = ({ job }) => {
  const [open, setOpen] = useState(false);
  if (!job.error) {
    return null;
  }
  const gate = gateFailureSummary(job);
  return html`<${Notice} tone="danger" role="status" title="Last error">
    <p>${gate ?? html`<${StartFailure} source=${job} />`}</p>
    <${JobCheckNotes} job=${job} />
    ${
      gate &&
      html`<${Disclosure}
        label="Show output"
        onToggle=${(/** @type {Event & {currentTarget: HTMLDetailsElement}} */ event) => setOpen(event.currentTarget.open)}
      >
        ${open && html`<${LogView} jobId=${job.id} kind="output" active=${false} gateEvidence=${job.error} />`}
      <//>`
    }
  <//>`;
};
