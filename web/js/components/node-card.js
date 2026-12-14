import { bytes, duration } from "../lib/format.js";
import { html } from "../lib/html.js";
import { nodeMetrics } from "../lib/node-stats.js";
import { href } from "../lib/router.js";
import { Badge, Meter, Time } from "./ui.js";

/**
 * Host metrics of one node (CPU, memory, disk, load, temperature) and the jobs it holds. `node` is a /cluster/status
 * entry with its `jobs` attached (see loadCluster).
 * @param {{ node: any, children?: any }} props
 */
export function NodeCard({ node, children }) {
  const m = nodeMetrics(node.stats);
  const jobs = /** @type {any[]} */ (node.jobs ?? []);
  return html`<article class="card stack" aria-labelledby=${`node-${node.id}`}>
    <div class="row between">
      <div>
        <h3 id=${`node-${node.id}`}>${node.name}</h3>
        <span class="muted small">${node.role}${node.address ? ` · ${node.address}` : ""} · v${node.version}</span>
      </div>
      <div class="row">
        ${node.leader ? html`<${Badge} tone="info" plain=${true}>leader<//>` : null}
        ${node.draining ? html`<${Badge} tone="warn">draining<//>` : null}
        ${node.health === "stale" ? html`<${Badge} tone="danger">unreachable<//>` : html`<${Badge} tone="ok">online<//>`}
      </div>
    </div>
    <${Meter} label=${m.cores ? `CPU (${m.cores} cores)` : "CPU"} value=${m.cpuPct} />
    <${Meter}
      label="Memory"
      value=${m.memPct}
      detail=${m.memTotal ? `${bytes(m.memUsed)} of ${bytes(m.memTotal)}` : undefined}
    />
    <${Meter}
      label=${m.diskMount ? `Disk (${m.diskMount})` : "Disk"}
      value=${m.diskPct}
      detail=${m.diskTotal ? `${bytes(m.diskUsed)} of ${bytes(m.diskTotal)}` : undefined}
    />
    <dl class="kv small">
      <dt>Load</dt>
      <dd>${m.load.length ? m.load.map((value) => (value === null ? "—" : value.toFixed(2))).join(" · ") : "—"}</dd>
      <dt>Temperature</dt>
      <dd>${m.tempC === null ? "—" : `${Math.round(m.tempC)} °C`}</dd>
      <dt>Uptime</dt>
      <dd>${m.uptimeSec === null ? "—" : duration(m.uptimeSec * 1000)}</dd>
      <dt>Capacity</dt>
      <dd>${node.capacity ?? "settings default"}</dd>
      <dt>Running</dt>
      <dd>${jobs.length}</dd>
      <dt>Last seen</dt>
      <dd><${Time} at=${node.lastSeenAt} /></dd>
      ${
        node.labels?.length
          ? html`<dt>Labels</dt>
              <dd>${node.labels.join(", ")}</dd>`
          : null
      }
    </dl>
    ${
      jobs.length > 0
        ? html`<ul class="bar-list" aria-label=${`Jobs on ${node.name}`}>
            ${jobs.map(
              (job) =>
                html`<li class="row between small">
                  <a href=${href(`/jobs/${job.id}`)}>${job.title}</a>
                  <span class="muted"
                    >${job.provider} · ${job.startedAt ? html`<${Time} at=${job.startedAt} />` : "starting"}</span
                  >
                </li>`,
            )}
          </ul>`
        : null
    }
    ${children}
  </article>`;
}
