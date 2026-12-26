import { ApprovalCard } from '../../components/approval-card.mjs';
import { decideApproval } from '../../components/decide-approval.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { DECISION_KIND } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { focusMoved } from '../../lib/list-focus.mjs';
import { deniedReason, isAdmin } from '../../lib/rights.mjs';
import { href } from '../../lib/router.mjs';
import { useApprovalFacts } from '../../lib/use-approval-facts.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { ChooseDecision } from './decision-actions.mjs';

/** @import { Decision } from '../../components/approval-card.mjs' */
/** @import { Markup } from '../../types.d.ts' */

/**
 * The approval's card, with the facts around it loaded.
 *
 * @param {{ approval: any, reload: () => Promise<void> }} props - The
 * approval and what reloads it
 * @returns {Markup} The card
 */
const OneCard = ({ approval, reload }) => {
  const writes =
    approval.kind === 'source.write' ? (approval.detail?.project ?? '') : '';
  const factsOf = useApprovalFacts([approval], writes);
  const facts = factsOf(approval);

  /** @param {Decision} decision - The decision */
  const decide = async decision => {
    const done = await decideApproval(approval, decision, facts);
    if (done) {
      await reload();
    }
  };

  return html`<${ApprovalCard}
    startOpen
    approval=${approval}
    facts=${facts}
    onDecide=${decide}
    denied=${deniedReason('approve', { name: facts.projectName ?? undefined })}
    withdraw=${isAdmin()}
  />`;
};

/**
 * One approval on its own, pending or decided, as a link from a job, the
 * history or a chat message opens it.
 *
 * @param {{ reference: string }} props - The approval's ref or id
 * @returns {Markup} The view
 */
export const SingleView = ({ reference: ref }) => {
  const approval = useResource(
    signal => api.get(`/approvals/${encodeURIComponent(ref)}`, { signal }),
    [ref],
    { events: ['approval.*'] }
  );
  const pending = approval.data?.state === 'pending';
  const Card = approval.data?.kind === DECISION_KIND ? ChooseDecision : OneCard;

  /** Keep focus on the decided card, including inside a request. */
  const finished = async () => {
    const card = document.querySelector(
      `.approval[data-row="${CSS.escape(approval.data.id)}"]`
    );
    const moved = focusMoved(card);
    // The shorter status badge can unwrap the heading on phones. Keep
    // the body anchored and leave room for the disappearing action bar.
    if (card && window.scrollY > 0) {
      for (const part of [card, card.firstElementChild]) {
        if (part) {
          const minHeight = `${part.getBoundingClientRect().height}px`;
          part.animate([{ minHeight }, { minHeight }], { fill: 'forwards' });
        }
      }
    }
    await approval.reload();
    if (card instanceof HTMLElement && !moved()) {
      card.tabIndex = -1;
      card.focus({ preventScroll: true });
    }
  };

  return html`<nav aria-label="Approvals">
      <a href=${href(pending ? '/approvals' : '/approvals?view=history')}
        ><span aria-hidden="true">‹</span
        >${' '}${pending ? 'Pending approvals' : 'Approval history'}</a
      >
    </nav>
    <${ErrorNotice} error=${approval.error} retry=${approval.reload} />
    ${approval.loading ? html`<${SkeletonCard} label="Loading approval" />` : null}
    ${
      approval.data
        ? html`<${Card}
            key=${approval.data.ref}
            startOpen
            approval=${approval.data}
            onDone=${finished}
            reload=${finished}
          />`
        : null
    }`;
};
