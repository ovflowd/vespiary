import { ApprovalKind } from '../../components/approval-card.mjs';
import { Deadline } from '../../components/deadline.mjs';
import { Notice } from '../../components/notice.mjs';
import { PagingFooter } from '../../components/paging.mjs';
import { SkeletonRow } from '../../components/skeleton.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { approvalPath, headline } from '../../lib/approvals.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
/** @import { usePending } from '../approvals/use-pending.mjs' */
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
 * @param {{ pending: ReturnType<typeof usePending> }} props - The job approvals
 * @returns {Markup} The notice, or nothing
 */
export const JobApprovals = ({ pending }) => {
  return html`<${ErrorNotice}
      error=${pending.error}
      retry=${pending.reload}
    /><${ApprovalNotice}
      approvals=${pending.items}
    />${pending.loading ? html`<${SkeletonRow} count=${1} />` : null}${pending.items.length ? html`<${PagingFooter} paging=${pending.paging} />` : null}`;
};
