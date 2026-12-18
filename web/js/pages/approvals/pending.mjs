import { ApprovalCard } from '../../components/approval-card.mjs';
import {
  Card,
  CliHint,
  Empty,
  ErrorNotice,
  Loaded,
} from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { byDeadline } from '../../lib/approvals.mjs';
import { APPROVALS_MAX } from '../../lib/constants.mjs';
import { plural } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { deniedReason, isAdmin } from '../../lib/rights.mjs';
import { decideApproval } from './decide.mjs';
import { useApprovalFacts } from './facts.mjs';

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
  const pending = useResource(
    signal =>
      api.get(`/approvals?state=pending&limit=${APPROVALS_MAX}`, { signal }),
    [],
    { events: ['approval.*'] }
  );
  /** @type {any[]} */
  const all = pending.data?.approvals ?? [];
  const list = byDeadline(all);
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
      empty=${list.length === 0}
      fallback=${html`<${NothingPending} />`}
    >
      <p class="muted small">
        ${plural(list.length, 'approval')} waiting, the soonest to expire first.
      </p>
      <div class="grid wide approvals">
        ${list.map(
          approval =>
            html`<${ApprovalCard}
              key=${approval.id}
              approval=${approval}
              facts=${factsOf(approval)}
              onDecide=${decide(approval)}
              denied=${deniedReason('approve', {
                name: factsOf(approval).projectName ?? undefined,
              })}
              withdraw=${isAdmin()}
            />`
        )}
      </div>
    <//>
    <${CliHint} cli="vespiary approvals ls" />`;
};
