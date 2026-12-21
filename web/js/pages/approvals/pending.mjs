import { ApprovalCard } from '../../components/approval-card.mjs';
import { PagingFooter } from '../../components/paging.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Card, Empty, ErrorNotice, Loaded } from '../../components/ui.mjs';
import { useBulk } from '../../lib/bulk.mjs';
import { DECISION_KIND } from '../../lib/constants.mjs';
import { plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { deniedReason, isAdmin } from '../../lib/rights.mjs';
import { decideApproval } from './decide.mjs';
import { ChooseDecision } from './decision-actions.mjs';
import { useApprovalFacts } from './facts.mjs';
import { usePending } from './use-pending.mjs';

/** @import { Decision } from '../../components/approval-card.mjs' */
/** @import { Markup } from '../../types.d.ts' */

/**
 * Moves focus to the page heading once a decided card is gone, so keyboard
 * and screen reader users are not left on nothing.
 *
 * @returns {void}
 */
export const focusPageTitle = () => {
  document.getElementById('page-title')?.focus();
};

/**
 * Nothing waits for a decision.
 *
 * @returns {Markup} The empty state
 */
const NothingPending = () =>
  html`<${Card}
    ><${Empty} title="Nothing is waiting for a decision"
      ><p class="muted">
        When an agent, an MCP client or Vespiary asks before a risky action, the
        approval shows here and in the chat group until someone answers or it
        expires.
      </p><//
    ><//
  >`;

/**
 * The pending approvals, the one that expires first first, each with what
 * it does and its decision buttons.
 *
 * @returns {Markup} The view
 */
export const PendingView = () => {
  const pending = usePending();
  const list = pending.items;
  const bulk = useBulk(
    'approvals',
    pending.pages,
    i => i.id,
    i => `${i.kind} ${i.ref}`
  );
  const factsOf = useApprovalFacts(
    list,
    list.some(item => item.kind === 'source.write') ? 'pending' : ''
  );

  /**
   * Decides one approval, then reloads the list.
   *
   * @param {any} approval - The approval
   * @returns {(decision: Decision) => Promise<void>} The card's handler
   */
  const decide = approval => async decision => {
    const done = await decideApproval(approval, decision, factsOf(approval));
    if (done) {
      await pending.reload();
      focusPageTitle();
    }
  };

  return html`<${ErrorNotice} error=${pending.error} retry=${pending.reload} />
    <${Loaded}
      loading=${pending.loading}
      skeleton=${html`<${SkeletonCard} label="Loading approvals" grid="grid wide approvals" />`}
      empty=${list.length === 0}
      fallback=${html`<${NothingPending} />`}
    >
      <p class="muted small">
        ${plural(list.length, 'approval')} shown, the soonest to expire first.
      </p>
      ${bulk.bar()}
      <div class="grid wide approvals">
        ${list.map(
          approval =>
            html`<div class="bulk-card" key=${approval.id}>
              ${bulk.check(approval)}${
                approval.kind === DECISION_KIND
                  ? html`<${ChooseDecision}
                      approval=${approval}
                      onDone=${async () => {
                        await pending.reload();
                        focusPageTitle();
                      }}
                    />`
                  : html`<${ApprovalCard}
                      approval=${approval}
                      facts=${factsOf(approval)}
                      onDecide=${decide(approval)}
                      denied=${deniedReason('approve', {
                        name: factsOf(approval).projectName ?? undefined,
                      })}
                      withdraw=${isAdmin()}
                    />`
              }
            </div>`
        )}
      </div>
      <${PagingFooter} grid="grid wide approvals" paging=${pending.paging} />
    <//>`;
};
