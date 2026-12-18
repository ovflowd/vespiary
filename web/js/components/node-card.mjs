import { bytes, DASH, duration } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { capacityLabel, nodeMetrics } from '../lib/node-stats.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { Entry, KeyValues } from './key-values.mjs';
import { TunnelBadge } from './tunnel-status.mjs';
import { Badge, Meter, Time } from './ui.mjs';

/** @import { Markup, NodeMetrics } from '../types.d.ts' */

/**
 * Used of total, in binary units.
 *
 * @param {number | null} used - Used bytes
 * @param {number | null} total - Total bytes
 * @returns {string | undefined} e.g. `3.1 GiB of 16 GiB`, or nothing when the
 * total is unknown
 */
const usedOf = (used, total) =>
  total ? `${bytes(used)} of ${bytes(total)}` : undefined;

/**
 * Whether a node runs no jobs by design: an admin left `agents` out of its
 * capabilities. Older daemons send no capabilities and always ran agents.
 *
 * @param {any} node - The node
 * @returns {boolean} True without the `agents` capability
 */
const runsNoJobs = node =>
  Array.isArray(node.capabilities) && !node.capabilities.includes('agents');

/**
 * A node's reachability. An asleep node only shares files, so going quiet is
 * no fault.
 *
 * @param {{ health: string }} props - The node's health
 * @returns {Markup} The badge
 */
const HealthBadge = ({ health }) => {
  if (health === 'stale') {
    return html`<${Badge} tone="danger">unreachable<//>`;
  }

  if (health === 'asleep') {
    return html`<${Badge}
      tone="neutral"
      detail="Not reporting, and runs nothing that needs it awake"
      >asleep<//
    >`;
  }

  return html`<${Badge} tone="ok">online<//>`;
};

/**
 * A satellite's tunnel to the primary, when the primary reports one.
 *
 * @param {{ tunnel: any, health: string }} props - The node's tunnel info
 * and health
 * @returns {Markup} The entry, or nothing for nodes without tunnels
 */
const TunnelEntry = ({ tunnel, health }) => {
  if (!tunnel) {
    return null;
  }

  return html`<${Entry} term="Tunnel"
    ><${TunnelBadge} tunnel=${tunnel} health=${health}
  /><//>`;
};

/**
 * Leader, draining and reachability badges of a node.
 *
 * @param {{ node: any }} props - The node
 * @returns {Markup} The badges
 */
const NodeBadges = ({ node }) =>
  html`<div class="row node-badges">
    ${node.leader ? html`<${Badge} tone="info" plain=${true}>leader<//>` : null}
    ${node.draining ? html`<${Badge} tone="warn">draining<//>` : null}
    ${runsNoJobs(node) ? html`<${Badge} plain=${true} detail="No agents capability">no jobs<//>` : null}
    <${HealthBadge} health=${node.health} />
  </div>`;

/**
 * Load, temperature, uptime, capacity and other facts of a node.
 *
 * @param {{ node: any, metrics: NodeMetrics, running: number }} props - The
 * node, its metrics and how many jobs it holds
 * @returns {Markup} The key-value list
 */
const NodeFacts = ({ node, metrics, running }) => {
  const load = metrics.load.length
    ? metrics.load
        .map(value => (value === null ? DASH : value.toFixed(2)))
        .join(' · ')
    : DASH;

  return html`<${KeyValues} small=${true}>
    <${Entry} term="Load">${load}<//>
    <${Entry} term="Temperature"
      >${metrics.tempC === null ? DASH : `${Math.round(metrics.tempC)} °C`}<//
    >
    <${Entry} term="Uptime"
      >${metrics.uptimeSec === null ? DASH : duration(metrics.uptimeSec * 1000)}<//
    >
    <${Entry} term="Capacity"
      >${runsNoJobs(node) && !node.jobCapacity ? '0, runs no agents' : capacityLabel(node)}<//
    >
    <${Entry} term="Running">${running}<//>
    <${Entry} term="Last seen"><${Time} at=${node.lastSeenAt} /><//>
    <${TunnelEntry} tunnel=${node.tunnel} health=${node.health} />
    ${node.labels?.length ? html`<${Entry} term="Labels">${node.labels.join(', ')}<//>` : null}
  <//>`;
};

/**
 * The jobs a node holds, linked.
 *
 * @param {{ node: any, jobs: any[] }} props - The node and its jobs
 * @returns {Markup} The list, or nothing when idle
 */
const NodeJobs = ({ node, jobs }) => {
  if (jobs.length === 0) {
    return null;
  }

  return html`<ul class="bar-list" aria-label=${`Jobs on ${node.name}`}>
    ${jobs.map(
      job =>
        html`<li class="row between small">
          <a href=${href(jobPath(job.id))}>${job.title}</a>
          <span class="muted"
            >${job.provider} ·
            ${job.startedAt ? html`<${Time} at=${job.startedAt} />` : 'starting'}</span
          >
        </li>`
    )}
  </ul>`;
};

/**
 * Host metrics of one node (CPU, memory, disk, load, temperature) and the jobs
 * it holds. `node` is a /cluster/status entry with its `jobs` attached (see
 * loadCluster).
 *
 * @param {{ node: any, children?: Markup }} props - The node, and content
 * pinned to the bottom of the card (chart, actions) so it lines up across a row
 * of cards whatever their facts
 * @returns {Markup} The card
 */
export const NodeCard = ({ node, children }) => {
  const metrics = nodeMetrics(node.stats);
  /** @type {any[]} */
  const jobs = node.jobs ?? [];

  return html`<article
    class="card stack node-card"
    aria-labelledby=${`node-${node.id}`}
  >
    <div class="node-card-head">
      <h3 id=${`node-${node.id}`}>${node.name}</h3>
      <${NodeBadges} node=${node} />
      <span class="muted small node-card-sub"
        >${node.role}${node.address ? ` · ${node.address}` : ''} ·
        v${node.version}</span
      >
    </div>
    <${Meter}
      label=${metrics.cores ? `CPU (${metrics.cores} cores)` : 'CPU'}
      value=${metrics.cpuPct}
    />
    <${Meter}
      label="Memory"
      value=${metrics.memPct}
      detail=${usedOf(metrics.memUsed, metrics.memTotal)}
    />
    <${Meter}
      label=${metrics.diskMount ? `Disk (${metrics.diskMount})` : 'Disk'}
      value=${metrics.diskPct}
      detail=${usedOf(metrics.diskUsed, metrics.diskTotal)}
    />
    <${NodeFacts} node=${node} metrics=${metrics} running=${jobs.length} />
    <${NodeJobs} node=${node} jobs=${jobs} />
    ${children ? html`<div class="node-card-foot">${children}</div>` : null}
  </article>`;
};
