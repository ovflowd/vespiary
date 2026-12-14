import { useMemo, useState } from "preact/hooks";

import { LineChart } from "../components/chart.js";
import { confirmAction } from "../components/dialog.js";
import { NodeCard } from "../components/node-card.js";
import {
  ActionButton,
  Badge,
  Card,
  CheckField,
  Empty,
  ErrorNotice,
  Loading,
  PageHeader,
  Time,
} from "../components/ui.js";
import { api } from "../lib/api.js";
import { bytes, pct } from "../lib/format.js";
import { useResource } from "../lib/hooks.js";
import { html } from "../lib/html.js";
import { CLUSTER_EVENTS, loadCluster } from "../lib/node-stats.js";
import { status } from "../lib/status.js";
import { toast } from "../lib/toast.js";

const HOUR_MS = 3_600_000;

/** @param {{ nodeId: string }} props */
function CpuHistory({ nodeId }) {
  const since = useMemo(() => Date.now() - HOUR_MS, [nodeId]);
  const samples = useResource(
    (signal) => api.get(`/nodes/${encodeURIComponent(nodeId)}/samples?since=${since}&limit=720`, { signal }),
    [nodeId, since],
    { intervalMs: 30_000 },
  );
  const points = /** @type {any[]} */ (/** @type {any} */ (samples.data)?.samples ?? []);
  if (points.length < 2) return html`<p class="muted small">CPU history appears after a few samples.</p>`;
  const last = points.at(-1);
  return html`<${LineChart}
    x=${points.map((point) => point.at)}
    series=${[{ label: "CPU %", values: points.map((point) => point.cpuPct) }]}
    summary=${`CPU over the last hour, now ${pct(last?.cpuPct)}`}
    height=${70}
    spark=${true}
    min=${0}
    max=${100}
  />`;
}

const LEVEL_TONES = /** @type {Record<string, 'ok' | 'warn' | 'danger'>} */ ({
  normal: "ok",
  pressure: "warn",
  critical: "danger",
});

/**
 * The janitor's last pass on the node serving the dashboard (GET /janitor/report), with a dry run and a real run.
 * @param {{ nodeName: string | undefined }} props
 */
function JanitorCard({ nodeName }) {
  const stored = useResource((signal) => api.get("/janitor/report", { signal }), []);
  const [fresh, setFresh] = useState(/** @type {any} */ (null));
  const [full, setFull] = useState(false);
  const report = fresh ?? /** @type {any} */ (stored.data)?.report ?? null;

  /** @param {boolean} apply */
  const run = async (apply) => {
    if (apply) {
      const ok = await confirmAction({
        title: "Clean up now?",
        body: "Runs what a dry run lists: idle worktrees and scratch space, old logs, and events, samples and audit rows past their retention. Data, keys, job results and dirty worktrees are never touched.",
        confirmLabel: "Clean up",
        danger: true,
      });
      if (!ok) return;
    }
    const result = await api.post("/janitor/run", { apply, full });
    setFresh(result.report);
    toast(apply ? `Freed about ${bytes(result.report.reclaimableBytes)}.` : "Dry run finished.", "ok");
  };

  return html`<${Card} title=${`Disk cleanup${nodeName ? ` on ${nodeName}` : ""}`}>
    <${ErrorNotice} error=${stored.error} retry=${stored.reload} />
    ${
      stored.loading
        ? html`<${Loading} />`
        : report
          ? html`<dl class="kv small">
                <dt>Last pass</dt>
                <dd><${Time} at=${report.at} /> · ${report.apply ? "applied" : "dry run"}</dd>
                <dt>Disk</dt>
                <dd>
                  <${Badge} tone=${LEVEL_TONES[report.level] ?? "neutral"}>${report.level}<//>
                  ${pct(report.disk.usedPct)} used, ${bytes(report.disk.freeBytes)} free
                </dd>
                <dt>${report.apply ? "Freed" : "Reclaimable"}</dt>
                <dd>${bytes(report.reclaimableBytes)}</dd>
              </dl>
              ${
                report.actions.length === 0
                  ? html`<p class="muted small">Nothing to clean.</p>`
                  : html`<div class="table-wrap">
                      <table>
                        <caption class="sr-only">
                          Cleanup actions
                        </caption>
                        <thead>
                          <tr>
                            <th scope="col">What</th>
                            <th scope="col">Path</th>
                            <th scope="col">Size</th>
                            <th scope="col">Note</th>
                          </tr>
                        </thead>
                        <tbody>
                          ${report.actions.map(
                            (/** @type {any} */ action) =>
                              html`<tr>
                                <td>${action.what}${action.done ? html` <${Badge} tone="ok">done<//>` : null}</td>
                                <td><code class="small">${action.path}</code></td>
                                <td class="nowrap">${bytes(action.bytes)}</td>
                                <td class="small">${action.note}</td>
                              </tr>`,
                          )}
                        </tbody>
                      </table>
                    </div>`
              }`
          : html`<p class="muted small">No janitor pass has run on this node yet.</p>`
    }
    <${CheckField}
      label="Full pass"
      checked=${full}
      onChange=${setFull}
      hint="Clean everything past its retention, even when the disk is not under pressure."
    />
    <div class="row end">
      <${ActionButton} class="small" onClick=${() => run(false)}>Dry run<//>
      <${ActionButton} class="small danger" onClick=${() => run(true)}>Clean up now<//>
    </div>
    <p class="muted small">
      From the CLI: <code>vespiary janitor report</code>, <code>vespiary janitor run --apply</code>
    </p>
  <//>`;
}

export function NodesPage() {
  const nodes = useResource(loadCluster, [], { events: CLUSTER_EVENTS, intervalMs: 15_000 });
  const list = nodes.data?.nodes ?? [];
  const current = status.value;

  /** @param {any} node */
  const drain = async (node) => {
    if (!node.draining) {
      const ok = await confirmAction({
        title: `Drain ${node.name}?`,
        body: "It finishes the jobs it is running and takes no new ones until you undrain it.",
        confirmLabel: "Drain",
      });
      if (!ok) return;
      await api.post(`/nodes/${encodeURIComponent(node.id)}/drain`, {});
    } else {
      await api.post(`/nodes/${encodeURIComponent(node.id)}/undrain`, {});
    }
    toast(node.draining ? `${node.name} takes jobs again.` : `${node.name} is draining.`, "ok");
    await nodes.reload();
  };

  /** @param {any} node */
  const remove = async (node) => {
    const ok = await confirmAction({
      title: `Remove ${node.name}?`,
      body: "Only for nodes that are gone for good. A node that is still running registers itself again.",
      confirmLabel: "Remove node",
      danger: true,
      typed: node.name,
    });
    if (!ok) return;
    await api.del(`/nodes/${encodeURIComponent(node.id)}`);
    toast(`${node.name} removed.`, "ok");
    await nodes.reload();
  };

  return html`<${PageHeader}
      title="Nodes"
      description=${
        current
          ? `Cluster mode: ${current.node.mode}. This dashboard is served by ${current.node.name}${current.node.leader ? ", the leader" : ""}.`
          : "Machines in this Vespiary."
      }
    />
    <${ErrorNotice} error=${nodes.error} retry=${nodes.reload} />
    ${
      nodes.loading
        ? html`<${Loading} />`
        : list.length === 0
          ? html`<${Card}><${Empty} title="No nodes registered" /><//>`
          : html`<div class="grid">
              ${list.map(
                (node) =>
                  html`<${NodeCard} node=${node}>
                    <${CpuHistory} nodeId=${node.id} />
                    <div class="row end">
                      <${ActionButton} class="small" onClick=${() => drain(node)}
                        >${node.draining ? "Undrain" : "Drain"}<//
                      >
                      ${
                        node.id === current?.node.id
                          ? null
                          : html`<${ActionButton} class="small danger" onClick=${() => remove(node)}>Remove<//>`
                      }
                    </div>
                  <//>`,
              )}
            </div>`
    }
    <${JanitorCard} nodeName=${current?.node.name} />
    <${Card} title="Add a node">
      <p>Satellite workers join this node over HTTPS with a <code>node</code> token:</p>
      <ol class="guide">
        <li>
          Create a token with role <code>node</code> under Security → API tokens (or
          <code>vespiary tokens create --role node</code>).
        </li>
        <li>On the new machine: <code>vespiary init --join ${window.location.origin} --token ${"<token>"}</code></li>
      </ol>
      <p class="muted small">
        For failover of the orchestrator, run members against a shared PostgreSQL instead (see the cluster docs).
      </p>
    <//>`;
}
