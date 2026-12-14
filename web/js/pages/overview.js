import { useEffect, useState } from "preact/hooks";

import { Icon } from "../components/icons.js";
import { NodeCard } from "../components/node-card.js";
import { Badge, Card, Empty, ErrorNotice, Loading, PageHeader, Stat, StateBadge, Time } from "../components/ui.js";
import { api } from "../lib/api.js";
import { compact, totalTokens, usd } from "../lib/format.js";
import { useResource } from "../lib/hooks.js";
import { html } from "../lib/html.js";
import { alerts, subscribe } from "../lib/live.js";
import { CLUSTER_EVENTS, loadCluster } from "../lib/node-stats.js";
import { href } from "../lib/router.js";
import { status } from "../lib/status.js";

const CHECKLIST_KEY = "vespiary.checklist.dismissed";

/** @param {import('../lib/live.js').LiveEvent} event */
function describe(event) {
  const d = event.data ?? {};
  const subject = event.subject?.id ?? "";
  switch (event.type) {
    case "job.queued":
      return `Job queued: ${d.title ?? subject}`;
    case "job.started":
      return `Job started: ${d.title ?? subject}`;
    case "job.succeeded":
      return `Job finished: ${d.title ?? subject}`;
    case "job.failed":
      return `Job failed: ${d.title ?? subject}${d.error ? ` (${d.error})` : ""}`;
    case "job.parked":
      return `Job parked: ${d.title ?? subject}`;
    case "request.posted":
      return `New request${d.title ? `: ${d.title}` : ""}`;
    case "approval.requested":
      return `Approval ${d.ref ?? ""} requested${d.summary ? `: ${d.summary}` : ""}`;
    case "approval.decided":
      return `Approval ${d.ref ?? ""} ${d.state ?? "decided"}`;
    case "orchestrator.state":
      return `Orchestrator is ${d.state}`;
    case "alert":
      return d.text ?? "Alert";
    default:
      return `${event.type}${subject ? ` · ${subject}` : ""}`;
  }
}

function GettingStarted() {
  const [dismissed, setDismissed] = useState(localStorage.getItem(CHECKLIST_KEY) === "1");
  const checks = useResource(async (signal) => {
    const accounts = await api.get("/accounts", { signal });
    const projects = await api.get("/projects", { signal });
    const people = await api.get("/people", { signal });
    const messaging = await api.get("/settings/messaging", { signal });
    return [
      { step: "accounts", label: "Add a provider account", done: accounts.accounts.length > 0 },
      { step: "project", label: "Register a project", done: projects.projects.length > 0 },
      { step: "messaging", label: "Connect a chat channel", done: messaging.value.channels.length > 0 },
      { step: "people", label: "Add the people who talk to Vespiary", done: people.people.length > 0 },
    ];
  }, []);
  if (dismissed || !checks.data || checks.data.every((item) => item.done)) return null;
  const done = checks.data.filter((item) => item.done).length;
  return html`<${Card}
    title=${`Finish setting up (${done} of ${checks.data.length})`}
    actions=${html`<button
      type="button"
      class="small ghost"
      onClick=${() => {
        localStorage.setItem(CHECKLIST_KEY, "1");
        setDismissed(true);
      }}
    >
      Hide
    </button>`}
  >
    <ul class="nav">
      ${checks.data.map(
        (item) =>
          html`<li>
            <a href=${href(`/setup/${item.step}`)}>
              <${Icon} name=${item.done ? "check" : "plus"} />
              <span>${item.label}</span>
              ${item.done ? html`<span class="sr-only">(done)</span>` : null}
            </a>
          </li>`,
      )}
    </ul>
  <//>`;
}

const ACTIVITY_TYPES = [
  "job.queued",
  "job.started",
  "job.succeeded",
  "job.failed",
  "job.parked",
  "request.posted",
  "approval.requested",
  "approval.decided",
  "approval.expired",
  "orchestrator.state",
  "alert",
];
const ACTIVITY_LIMIT = 12;

/**
 * Newest first, each event once: the recent events loaded on mount and the live ones can overlap.
 * @param {import('../lib/live.js').LiveEvent[]} recent
 * @param {import('../lib/live.js').LiveEvent[]} live
 */
function mergeActivity(recent, live) {
  const byId = new Map([...recent, ...live].map((event) => [event.id, event]));
  return [...byId.values()].toSorted((a, b) => b.id - a.id).slice(0, ACTIVITY_LIMIT);
}

function Activity() {
  const recent = useResource(
    (signal) => api.get(`/events/recent?limit=${ACTIVITY_LIMIT}&types=${ACTIVITY_TYPES.join(",")}`, { signal }),
    [],
  );
  const [live, setLive] = useState(/** @type {import('../lib/live.js').LiveEvent[]} */ ([]));
  useEffect(
    () => subscribe(ACTIVITY_TYPES, (event) => setLive((current) => [event, ...current].slice(0, ACTIVITY_LIMIT))),
    [],
  );
  const events = mergeActivity(/** @type {any} */ (recent.data)?.events ?? [], live);
  return html`<${Card} title="Live activity">
    <${ErrorNotice} error=${recent.error} retry=${recent.reload} />
    ${
      events.length === 0
        ? html`<p class="muted small">Events appear here as they happen.</p>`
        : html`<ul class="bar-list" aria-live="polite">
            ${events.map(
              (event) =>
                html`<li class="row between small">
                  <span>${describe(event)}</span><span class="muted"><${Time} at=${event.at} /></span>
                </li>`,
            )}
          </ul>`
    }
  <//>`;
}

export function OverviewPage() {
  const nodes = useResource(loadCluster, [], { events: CLUSTER_EVENTS, intervalMs: 15_000 });
  const running = useResource((signal) => api.get("/queue?state=running", { signal }), [], {
    events: ["job.*"],
  });
  const current = status.value;
  const today = current?.usage.today;
  const orchestrator = current?.orchestrator;
  const nodeList = nodes.data?.nodes ?? [];
  const leader = nodeList.find((node) => node.leader);
  const runningJobs = /** @type {any[]} */ (/** @type {any} */ (running.data)?.jobs ?? []);

  return html`<${PageHeader} title="Overview" description="What the hive is doing right now." />
    <div class="stack">
      <${GettingStarted} />
      ${
        alerts.value.length > 0
          ? html`<div class="notice warn" role="status">
              <strong>Recent alerts</strong>
              <ul>
                ${alerts.value.slice(0, 5).map(
                  (alert) =>
                    html`<li>
                      ${alert.data.text} <span class="muted small">(<${Time} at=${alert.at} />)</span>
                    </li>`,
                )}
              </ul>
            </div>`
          : null
      }
      ${
        current
          ? html`<div class="stats">
              <${Stat}
                label="Running"
                value=${(current.jobs.running ?? 0) + (current.jobs.leased ?? 0)}
                href=${href("/queue?state=running")}
              />
              <${Stat} label="Queued" value=${current.jobs.queued ?? 0} href=${href("/queue")} />
              <${Stat} label="Parked" value=${current.jobs.parked ?? 0} href=${href("/queue?state=parked")} />
              <${Stat} label="Failed" value=${current.jobs.failed ?? 0} href=${href("/queue?state=failed")} />
              <${Stat} label="Open requests" value=${current.requests.open} href=${href("/requests")} />
              <${Stat} label="Pending approvals" value=${current.approvals.pending} href=${href("/approvals")} />
              <${Stat}
                label="Tokens today"
                value=${compact(totalTokens(today))}
                href=${href("/usage")}
                hint=${usd(today?.costUsd ?? null)}
              />
            </div>`
          : html`<${Loading} />`
      }
      <div class="grid wide">
        <${Card} title="Orchestrator" actions=${html`<a class="button small" href=${href("/orchestrator")}>Open</a>`}>
          ${
            orchestrator
              ? html`<dl class="kv">
                  <dt>State</dt>
                  <dd><${StateBadge} state=${orchestrator.state} /></dd>
                  <dt>Since</dt>
                  <dd><${Time} at=${orchestrator.at} /></dd>
                  ${
                    orchestrator.provider
                      ? html`<dt>Provider</dt>
                          <dd>${orchestrator.provider}${orchestrator.model ? ` · ${orchestrator.model}` : ""}</dd>`
                      : null
                  }
                  <dt>Leader</dt>
                  <dd>${leader ? `${leader.name}${leader.id === current?.node.id ? " (this node)" : ""}` : "—"}</dd>
                </dl>`
              : html`<${Loading} />`
          }
        <//>
        <${Card} title="Running jobs" actions=${html`<a class="button small" href=${href("/queue")}>Queue</a>`}>
          <${ErrorNotice} error=${running.error} retry=${running.reload} />
          ${
            runningJobs.length === 0
              ? html`<p class="muted small">Nothing is running.</p>`
              : html`<ul class="bar-list">
                  ${runningJobs.slice(0, 8).map(
                    (job) =>
                      html`<li class="row between small">
                        <a href=${href(`/jobs/${job.id}`)}>${job.title}</a>
                        <span class="muted">${job.provider} · <${Time} at=${job.startedAt} /></span>
                      </li>`,
                  )}
                </ul>`
          }
        <//>
        <${Activity} />
      </div>
      <section aria-labelledby="hosts-title" class="stack">
        <div class="row between">
          <h2 id="hosts-title">Hosts</h2>
          ${current ? html`<${Badge} plain=${true}>${current.nodes.total} ${current.nodes.total === 1 ? "node" : "nodes"}<//>` : null}
        </div>
        <${ErrorNotice} error=${nodes.error} retry=${nodes.reload} />
        ${
          nodes.loading
            ? html`<${Loading} />`
            : nodeList.length === 0
              ? html`<${Empty} title="No nodes have registered yet" />`
              : html`<div class="grid">${nodeList.map((node) => html`<${NodeCard} node=${node} />`)}</div>`
        }
      </section>
    </div>`;
}
