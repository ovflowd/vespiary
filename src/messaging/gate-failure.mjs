import { gateFailureSummary } from '#web/lib/gate-failure.mjs';

import { lineExcerpt } from './approval-text.mjs';

/** @import { Services } from '#services/types.d.ts' */

/** @param {Services} services - Dashboard settings
 * @param {{error?:string|null,metadata?:Record<string,unknown>,gateFailureSummary?:unknown}} source - Job or failure event
 * @param {string} jobId - The job with the complete output
 * @returns {Promise<string|null>} A literal summary with a way to open its output
 */
export const gateFailureInChat = async (services, source, jobId) => {
  const summary = gateFailureSummary(source);
  if (!summary) {
    return null;
  }

  const literal = lineExcerpt(summary, Infinity);
  const { publicUrl } = await services.settings.get('instance');
  if (!publicUrl) {
    return `${literal} (full output on the job page)`;
  }
  const link = new URL(`/jobs/${encodeURIComponent(jobId)}`, publicUrl);
  return `${literal} [Open check output](${link.href.replaceAll(')', '%29')})`;
};
