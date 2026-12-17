import { ActionButton } from '../components/buttons.mjs';
import { confirmAction } from '../components/dialog.mjs';
import { ItemCard } from '../components/item-card.mjs';
import { Entry, KeyValues } from '../components/key-values.mjs';
import { LogBox } from '../components/log-box.mjs';
import { Markdown } from '../components/markdown.mjs';
import { Tabs } from '../components/tabs.mjs';
import {
  Card,
  Empty,
  ErrorNotice,
  Loaded,
  PageHeader,
  StateBadge,
  Time,
} from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { DASH } from '../lib/format.mjs';
import { useResource, useTick } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { href, location, setQuery } from '../lib/router.mjs';
import { toast } from '../lib/toast.mjs';

/** @import { Markup } from '../types.d.ts' */

/** Approval cards re-render this often, so expiry times stay right. */
const APPROVAL_TICK_MS = 10_000;

const TABS = [
  { id: 'pending', label: 'Pending' },
  { id: 'history', label: 'History' },
];

/** What the toast says after each decision. */
const DECIDED = { approve: 'approved', deny: 'denied', cancel: 'withdrawn' };

/**
 * Approves, denies or withdraws an approval (withdrawing asks first).
 *
 * @param {any} approval - The approval
 * @param {'approve' | 'deny' | 'cancel'} action - The decision
 * @returns {Promise<boolean>} False when the user backed out
 */
const decideApproval = async (approval, action) => {
  const ref = encodeURIComponent(approval.ref);
  if (action === 'approve') {
    await api.post(`/approvals/${ref}/approve`, {});

    return true;
  }

  if (action === 'deny') {
    await api.post(`/approvals/${ref}/deny`, {});

    return true;
  }

  const ok = await confirmAction({
    title: `Withdraw approval ${approval.ref}?`,
    body: 'The requester is told it was cancelled, which it treats like a denial.',
    confirmLabel: 'Withdraw',
    danger: true,
  });
  if (ok) {
    await api.post(`/approvals/${ref}/cancel`, {});
  }

  return ok;
};

/**
 * Who asked, for which job, and when it expires or how it was decided.
 *
 * @param {{ approval: any }} props - The approval
 * @returns {Markup} The key-value list
 */
const ApprovalFacts = ({ approval }) =>
  html`<${KeyValues} small=${true}>
    <${Entry} term="Requested by"
      >${approval.requestedBy} · <${Time} at=${approval.createdAt}
    /><//>
    ${approval.jobId ? html`<${Entry} term="Job"><a href=${href(`/jobs/${approval.jobId}`)}>${approval.jobId}</a><//>` : null}
    ${
      approval.state === 'pending'
        ? html`<${Entry} term="Expires"
            ><${Time} at=${approval.expiresAt} /> (then it counts as denied)<//
          >`
        : html`<${Entry} term="Decided">
            ${approval.decidedBy ?? DASH}${approval.decidedVia ? ` via ${approval.decidedVia}` : ''}
            ·
            <${Time} at=${approval.decidedAt} />
          <//>`
    }
  <//>`;

/**
 * Withdraw, deny and approve buttons of a pending approval.
 *
 * @param
 * {{ approval: any, decide: (action: 'approve' | 'deny' | 'cancel') => Promise<void> }}
 * props - The approval and the decision action
 * @returns {Markup} The button row
 */
const Decisions = ({ approval, decide }) =>
  html`<div class="row end">
    <${ActionButton} class="small ghost" onClick=${() => decide('cancel')}
      >Withdraw<//
    >
    <${ActionButton}
      class="danger"
      onClick=${() => decide('deny')}
      label=${`Deny ${approval.ref}`}
      >Deny<//
    >
    <${ActionButton}
      class="primary"
      onClick=${() => decide('approve')}
      label=${`Approve ${approval.ref}`}
      >Approve<//
    >
  </div>`;

/**
 * One approval: what is asked, its state, details, and the decision buttons
 * while pending.
 *
 * @param {{ approval: any, onDecided: () => void }} props - The approval, and
 * what to do after a decision
 * @returns {Markup} The card
 */
const ApprovalCard = ({ approval, onDecided }) => {
  useTick(APPROVAL_TICK_MS);
  const hasDetail = approval.detail && Object.keys(approval.detail).length > 0;

  /** @param {'approve' | 'deny' | 'cancel'} action - The decision */
  const decide = async action => {
    const done = await decideApproval(approval, action);
    if (!done) {
      return;
    }

    toast(`${approval.ref} ${DECIDED[action]}.`, 'ok');
    onDecided();
  };

  return html`<${ItemCard}
    title=${html`<code>${approval.ref}</code> ${approval.kind}`}
    aside=${html`<${StateBadge} state=${approval.state} />`}
  >
    <${Markdown} text=${approval.summary} />
    <${ApprovalFacts} approval=${approval} />
    ${
      hasDetail
        ? html`<details>
            <summary>Details</summary>
            <${LogBox}
              label=${`Details of ${approval.ref}`}
              text=${JSON.stringify(approval.detail, null, 2)}
            />
          </details>`
        : null
    }
    ${approval.state === 'pending' ? html`<${Decisions} approval=${approval} decide=${decide} />` : null}
  <//>`;
};

/**
 * Risky actions agents asked to take: the pending ones, or the decided history.
 *
 * @returns {Markup} The page
 */
export const ApprovalsPage = () => {
  const view =
    location.value.query.get('view') === 'history' ? 'history' : 'pending';
  const approvals = useResource(
    signal =>
      view === 'pending'
        ? api.get('/approvals?state=pending', { signal })
        : api.get('/approvals?limit=200', { signal }),
    [view],
    { events: ['approval.*'] }
  );
  /** @type {any[]} */
  const all = approvals.data?.approvals ?? [];
  const items =
    view === 'pending' ? all : all.filter(item => item.state !== 'pending');

  return html`<${PageHeader}
      title="Approvals"
      description="Risky actions agents asked to take. Approve or deny here, or reply in the chat group with the ref."
    />
    <${Tabs}
      label="Approval views"
      value=${view}
      onChange=${(/** @type {string} */ next) => setQuery({ view: next === 'pending' ? null : next })}
      tabs=${TABS}
    />
    <div
      role="tabpanel"
      id=${`panel-${view}`}
      aria-labelledby=${`tab-${view}`}
      class="stack"
    >
      <${ErrorNotice} error=${approvals.error} retry=${approvals.reload} />
      <${Loaded}
        loading=${approvals.loading}
        empty=${items.length === 0}
        fallback=${html`<${Card}><${Empty} title=${view === 'pending' ? 'Nothing to approve' : 'No decisions yet'} /><//>`}
      >
        <div class="grid wide">
          ${items.map(approval => html`<${ApprovalCard} approval=${approval} onDecided=${approvals.reload} />`)}
        </div>
      <//>
    </div>`;
};
