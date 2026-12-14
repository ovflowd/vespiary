import { confirmAction } from "../components/dialog.js";
import {
  ActionButton,
  Card,
  Empty,
  ErrorNotice,
  Loading,
  PageHeader,
  StateBadge,
  Tabs,
  Time,
} from "../components/ui.js";
import { api } from "../lib/api.js";
import { useResource, useTick } from "../lib/hooks.js";
import { html } from "../lib/html.js";
import { href, location, setQuery } from "../lib/router.js";
import { toast } from "../lib/toast.js";

/**
 * @param {{ approval: any, onDecided: () => void }} props
 */
function ApprovalCard({ approval, onDecided }) {
  useTick(10_000);
  const ref = encodeURIComponent(approval.ref);
  const pending = approval.state === "pending";
  const hasDetail = approval.detail && Object.keys(approval.detail).length > 0;

  /** @param {'approve' | 'deny' | 'cancel'} action */
  const decide = async (action) => {
    if (action === "cancel") {
      const ok = await confirmAction({
        title: `Withdraw approval ${approval.ref}?`,
        body: "The requester is told it was cancelled, which it treats like a denial.",
        confirmLabel: "Withdraw",
        danger: true,
      });
      if (!ok) return;
      await api.post(`/approvals/${ref}/cancel`, {});
    } else if (action === "approve") {
      await api.post(`/approvals/${ref}/approve`, {});
    } else {
      await api.post(`/approvals/${ref}/deny`, {});
    }
    toast(`${approval.ref} ${action === "approve" ? "approved" : action === "deny" ? "denied" : "withdrawn"}.`, "ok");
    onDecided();
  };

  return html`<article class="card stack" aria-labelledby=${`approval-${approval.id}`}>
    <div class="row between">
      <h3 id=${`approval-${approval.id}`}><code>${approval.ref}</code> ${approval.kind}</h3>
      <${StateBadge} state=${approval.state} />
    </div>
    <p class="prose">${approval.summary}</p>
    <dl class="kv small">
      <dt>Requested by</dt>
      <dd>${approval.requestedBy} · <${Time} at=${approval.createdAt} /></dd>
      ${
        approval.jobId
          ? html`<dt>Job</dt>
              <dd><a href=${href(`/jobs/${approval.jobId}`)}>${approval.jobId}</a></dd>`
          : null
      }
      ${
        pending
          ? html`<dt>Expires</dt>
              <dd><${Time} at=${approval.expiresAt} /> (then it counts as denied)</dd>`
          : html`<dt>Decided</dt>
              <dd>
                ${approval.decidedBy ?? "—"}${approval.decidedVia ? ` via ${approval.decidedVia}` : ""} ·
                <${Time} at=${approval.decidedAt} />
              </dd>`
      }
    </dl>
    ${
      hasDetail
        ? html`<details>
            <summary>Details</summary>
            <pre class="log">${JSON.stringify(approval.detail, null, 2)}</pre>
          </details>`
        : null
    }
    ${
      pending
        ? html`<div class="row end">
            <${ActionButton} class="small ghost" onClick=${() => decide("cancel")}>Withdraw<//>
            <${ActionButton} class="danger" onClick=${() => decide("deny")} label=${`Deny ${approval.ref}`}>Deny<//>
            <${ActionButton} class="primary" onClick=${() => decide("approve")} label=${`Approve ${approval.ref}`}
              >Approve<//
            >
          </div>`
        : null
    }
  </article>`;
}

export function ApprovalsPage() {
  const view = location.value.query.get("view") === "history" ? "history" : "pending";
  const approvals = useResource(
    (signal) =>
      view === "pending"
        ? api.get("/approvals?state=pending", { signal })
        : api.get("/approvals?limit=200", { signal }),
    [view],
    { events: ["approval.*"] },
  );
  const all = /** @type {any[]} */ (/** @type {any} */ (approvals.data)?.approvals ?? []);
  const items = view === "pending" ? all : all.filter((item) => item.state !== "pending");

  return html`<${PageHeader}
      title="Approvals"
      description="Risky actions agents asked to take. Approve or deny here, or reply in the chat group with the ref."
    />
    <${Tabs}
      label="Approval views"
      value=${view}
      onChange=${(/** @type {string} */ next) => setQuery({ view: next === "pending" ? null : next })}
      tabs=${[
        { id: "pending", label: "Pending" },
        { id: "history", label: "History" },
      ]}
    />
    <div role="tabpanel" id=${`panel-${view}`} aria-labelledby=${`tab-${view}`} class="stack">
      <${ErrorNotice} error=${approvals.error} retry=${approvals.reload} />
      ${
        approvals.loading
          ? html`<${Loading} />`
          : items.length === 0
            ? html`<${Card}><${Empty} title=${view === "pending" ? "Nothing to approve" : "No decisions yet"} /><//>`
            : html`<div class="grid wide">
                ${items.map((approval) => html`<${ApprovalCard} approval=${approval} onDecided=${approvals.reload} />`)}
              </div>`
      }
    </div>`;
}
