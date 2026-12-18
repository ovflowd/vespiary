import { ApprovalKind } from '../../components/approval-card.mjs';
import { Deadline } from '../../components/deadline.mjs';
import { Notice } from '../../components/notice.mjs';
import { api } from '../../lib/api.mjs';
import { approvalPath, headline } from '../../lib/approvals.mjs';
import { APPROVALS_MAX } from '../../lib/constants.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * What a job waits for: its pending approvals, each linked to where it is
 * decided, with its deadline.
 *
 * @param {{ approvals: any[] }} props - The job's pending approvals
 * @returns {Markup} The notice, or nothing when none waits
 */
export const ApprovalNotice = ({ approvals }) => {
  if (approvals.length === 0) {
    return null;
  }

  return html`<${Notice}
    tone="warn"
    role="status"
    title=${approvals.length === 1 ? 'Waiting for an approval' : `Waiting for ${approvals.length} approvals`}
  >
    <ul class="bar-list activity-list">
      ${approvals.map(
        approval =>
          html`<li>
            <span>
              <a href=${href(approvalPath(approval.ref))}
                ><${ApprovalKind} kind=${approval.kind} />${' '}<code
                  >${approval.ref}</code
                ></a
              >
              <span class="muted small"> ${headline(approval.summary)}</span>
            </span>
            <${Deadline} at=${approval.expiresAt} />
          </li>`
      )}
    </ul>
  <//>`;
};

/**
 * The job's pending approvals, kept live.
 *
 * @param {{ jobId: string }} props - The job
 * @returns {Markup} The notice, or nothing
 */
export const JobApprovals = ({ jobId }) => {
  const pending = useResource(
    signal =>
      api.get(`/approvals?state=pending&limit=${APPROVALS_MAX}`, { signal }),
    [],
    { events: ['approval.*'] }
  );
  /** @type {any[]} */
  const all = pending.data?.approvals ?? [];

  return html`<${ApprovalNotice}
    approvals=${all.filter(approval => approval.jobId === jobId)}
  />`;
};
