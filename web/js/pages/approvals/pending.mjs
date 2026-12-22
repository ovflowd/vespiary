import { useState } from 'preact/hooks';

import { ApprovalCard } from '../../components/approval-card.mjs';
import { ActionButton } from '../../components/buttons.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { PagingFooter } from '../../components/paging.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Card, Empty, ErrorNotice, Loaded } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useBulk } from '../../lib/bulk.mjs';
import { DECISION_KIND } from '../../lib/constants.mjs';
import { plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { afterRow } from '../../lib/list-focus.mjs';
import { partitionApprovalBatch } from '../../lib/request-drafts.mjs';
import { deniedReason, isAdmin } from '../../lib/rights.mjs';
import { signIn } from '../../lib/session.mjs';
import { toast } from '../../lib/toast.mjs';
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

/** @param {{selected:any[],clear:()=>void}} bulk - Selection at confirmation
 * @param {()=>Promise<void>} reload - Refresh pending approvals */
function useApproveBatch(bulk, reload) {
  const [skipped, setSkipped] = useState(
    /** @type {{ref:string, reason:string}[]} */ ([])
  );
  /** Confirm the snapshot selected by the owner with one passkey sign-in. */
  async function approveBatch() {
    const selection = new Map(bulk.selected.map(row => [row.id, row.ref]));
    const { ids, skipped: drafts } = partitionApprovalBatch(selection);
    setSkipped(drafts);
    if (!ids.length) {
      return;
    }
    const confirmed = await confirmAction({
      title: `Approve ${plural(ids.length, 'selected approval')}?`,
      body: 'Each request uses its default option. Decisions with unsent notes stay open. Requests that require a separate choice or fail approval checks stay open.',
      confirmLabel: 'Confirm with passkey',
    });
    if (!confirmed) {
      return;
    }
    await signIn();
    const result = await api.post('/approvals/bulk-approve', {
      ids,
    });
    setSkipped([
      ...drafts,
      ...result.skipped.map(
        /** @param {{id:string,reason:string}} item - Skipped approval */ item => ({
          ref: selection.get(item.id) ?? item.id,
          reason: item.reason,
        })
      ),
    ]);
    toast(`${plural(result.approved.length, 'approval')} approved.`, 'ok');
    bulk.clear();
    await reload();
    focusPageTitle();
  }

  return { skipped, approveBatch };
}

/** @param {{items:{ref:string,reason:string}[]}} props - Skipped approval explanations */
const SkippedApprovals = ({ items }) =>
  items.length > 0 &&
  html`<${Card} title="Skipped approvals">
    <ul>
      ${items.map(item => html`<li key=${item.ref}><strong>${item.ref}</strong> ${item.reason}</li>`)}
    </ul>
  <//>`;

/**
 * One pending approval with its bulk checkbox.
 *
 * @param
 * {{ approval: any, check: Markup, facts: any, decide: (decision: Decision) => Promise<void>, finished: (id: string) => Promise<void> }}
 * props - The approval, its checkbox, facts and decision handlers
 * @returns {Markup} The card
 */
const PendingCard = ({ approval, check, facts, decide, finished }) =>
  approval.kind === DECISION_KIND
    ? html`<${ChooseDecision}
        check=${check}
        approval=${approval}
        onDone=${() => finished(approval.id)}
      />`
    : html`<${ApprovalCard}
        check=${check}
        approval=${approval}
        facts=${facts}
        onDecide=${decide}
        denied=${deniedReason('approve', {
          name: facts.projectName ?? undefined,
        })}
        withdraw=${isAdmin()}
      />`;

/** @param {{count:number,selectAll?:()=>Promise<void>}} props - Show Select all until the bulk bar takes over. */
const PendingToolbar = ({ count, selectAll }) =>
  html`<div class="row">
    <span class="muted small">
      ${plural(count, 'approval')} shown, the soonest to expire first.
    </span>
    ${selectAll && html`<${ActionButton} class="small ghost" onClick=${selectAll}>Select all matching<//>`}
  </div>`;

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
  const { skipped, approveBatch } = useApproveBatch(bulk, pending.reload);
  const factsOf = useApprovalFacts(
    list,
    list.some(item => item.kind === 'source.write') ? 'pending' : ''
  );

  /** @param {string} id - Approval leaving the pending list */
  const finished = async id => {
    const focus = afterRow(
      '.approvals .approval',
      id,
      '.approval-actions button.primary, .approval-actions:not(:has(.primary)) button, .decision-options button'
    );
    await pending.reload();
    focus();
  };

  /**
   * Decides one approval, then reloads the list.
   *
   * @param {any} approval - The approval
   * @returns {(decision: Decision) => Promise<void>} The card's handler
   */
  const decide = approval => async decision => {
    const done = await decideApproval(approval, decision, factsOf(approval));
    if (done) {
      await finished(approval.id);
    }
  };

  return html`<${ErrorNotice} error=${pending.error} retry=${pending.reload} />
    <${SkippedApprovals} items=${skipped} />
    <${Loaded}
      loading=${pending.loading}
      skeleton=${html`<${SkeletonCard} label="Loading approvals" grid="grid wide approvals" />`}
      empty=${list.length === 0}
      fallback=${html`<${NothingPending} />`}
    >
      <h2 class="sr-only">Pending approvals</h2>
      <${PendingToolbar}
        count=${list.length}
        selectAll=${bulk.selected.length ? undefined : bulk.selectAll}
      />
      ${bulk.bar(isAdmin() ? [{ label: 'Approve selected', icon: 'check', run: approveBatch }] : [])}
      <div class="grid wide approvals">
        ${list.map(
          approval =>
            html`<${PendingCard}
              key=${approval.id}
              approval=${approval}
              check=${bulk.check(approval)}
              facts=${factsOf(approval)}
              decide=${decide(approval)}
              finished=${finished}
            />`
        )}
      </div>
      <${PagingFooter} grid="grid wide approvals" paging=${pending.paging} />
    <//>`;
};
