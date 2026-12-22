import { bytes, DASH, duration, pct } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { capacityLabel, nodeMetrics } from '../lib/node-stats.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { JobActions } from './job-actions.mjs';
import { Entry, KeyValues } from './key-values.mjs';
import { ListCard } from './list-card.mjs';
import { JobModelButton } from './model-picker.mjs';
import { Tooltip } from './tooltip.mjs';
import { JobTitle } from './truncated-text.mjs';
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
 * The disk's share in use, with its mount point and space in a tooltip.
 *
 * @param {{ metrics: NodeMetrics }} props - The node's metrics
 * @returns {Markup} The percentage
 */
const DiskDetail = ({ metrics }) => {
  if (metrics.diskPct === null || metrics.diskPct === undefined) {
    return DASH;
  }

  const free =
    metrics.diskTotal && metrics.diskUsed !== null
      ? `${bytes(metrics.diskTotal - metrics.diskUsed)} free of ${bytes(metrics.diskTotal)}`
      : null;
  const where = [metrics.diskMount, free].filter(Boolean).join(' · ');

  return where
    ? html`<${Tooltip} content=${where}>
        <button type="button" class="meter-detail">
          ${pct(metrics.diskPct)}
        </button>
      <//>`
    : pct(metrics.diskPct);
};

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
    return html`<${Badge} tone="danger">Unreachable<//>`;
  }

  if (health === 'asleep') {
    return html`<${Badge}
      tone="neutral"
      detail="Not reporting, and runs nothing that needs it awake"
      >asleep<//
    >`;
  }

  return html`<${Badge} tone="ok">Online<//>`;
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
 * Leader, draining and reachability badges of a node, after any its page
 * adds.
 *
 * @param {{ node: any, status?: Markup }} props - The node, and badges of
 * the page's own
 * @returns {Markup} The badges
 */
const NodeBadges = ({ node, status }) =>
  html`<div class="row node-badges">
    ${status}
    ${node.leader ? html`<${Badge} tone="info" plain=${true}>Leader<//>` : null}
    ${node.draining ? html`<${Badge} tone="warn">Draining<//>` : null}
    ${runsNoJobs(node) ? html`<${Badge} plain=${true} detail="No agents capability">No jobs<//>` : null}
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
    ${
      metrics.delayMs === null
        ? null
        : html`<${Entry} term="Response delay"
            ><${Tooltip}
              content=${`How long requests waited for the daemon over the last 10 seconds: ${metrics.delayMs} ms for the slowest 1%, ${metrics.delayMaxMs} ms at most.`}
              ><button type="button" class="meter-detail">
                ${metrics.delayMs} ms
              </button><//
            ><//
          >`
    }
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
 * The active jobs on an overview or node card.
 *
 * @param {{ jobs: any[], label: string, reload?: () => void }} props - Jobs, list name and refresh after cancelling
 * @returns {Markup} The list, or nothing when idle
 */
export const ActiveJobList = ({ jobs, label, reload }) => {
  if (jobs.length === 0) {
    return null;
  }

  return html`<ul class="bar-list" aria-label=${label}>
    ${jobs.map(
      job =>
        html`<li key=${job.id} class="active-job small">
          <${JobTitle} job=${job} href=${href(jobPath(job.id))} />
          <span class="muted"
            ><${JobModelButton} key=${job.id} job=${job} reload=${reload} /> ·
            ${job.startedAt ? html`<${Time} at=${job.startedAt} />` : 'starting'}</span
          >
          ${reload ? html`<${JobActions} job=${job} reload=${reload} />` : null}
        </li>`
    )}
  </ul> `;
};

/**
 * Host metrics of one node (CPU, memory, disk, load, temperature) and the jobs
 * it holds. `node` is a /cluster/status entry with its `jobs` attached (see
 * loadCluster). The header and the stats are the card's first two rows, and
 * each child one more, so that in a `.node-grid` the same sections of the
 * cards in a row line up.
 *
 * @param {{ node: any, jobLimit?:number, reload?: () => void, status?: Markup, children?: Markup }} props - The
 * node, badges of the page's own for its header, and the sections below the
 * stats (chart, capabilities, actions)
 * @returns {Markup} The card
 */
export const NodeCard = ({ node, jobLimit, reload, status, children }) => {
  const metrics = nodeMetrics(node.stats);
  /** @type {any[]} */
  const jobs = node.jobs ?? [];

  return html`<article
    class="card stack node-card"
    aria-labelledby=${`node-${node.id}`}
  >
    <div class="node-card-head">
      <h3 id=${`node-${node.id}`}>${node.name}</h3>
      <${NodeBadges} node=${node} status=${status} />
      <span class="muted small node-card-sub"
        >${node.role}${node.address ? ` · ${node.address}` : ''} ·
        v${node.version}</span
      >
    </div>
    <div class="stack node-card-stats">
      ${typeof node.stats?.memoryWarning === 'string' ? html`<p role="alert">${node.stats.memoryWarning}</p>` : null}
      ${typeof node.stats?.eventLoop?.cause === 'string' ? html`<p role="alert">Slow to respond. ${node.stats.eventLoop.cause}</p>` : null}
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
        label="Disk"
        value=${metrics.diskPct}
        detail=${html`<${DiskDetail} metrics=${metrics} />`}
      />
      <${NodeFacts} node=${node} metrics=${metrics} running=${jobs.length} />
      ${
        jobs.length
          ? html`<${ListCard} title="Running jobs" count=${jobs.length}>
              <${ActiveJobList}
                label=${`Jobs on ${node.name}`}
                jobs=${jobs.slice(0, jobLimit)}
                reload=${reload}
              />
            <//>`
          : null
      }
    </div>
    ${children}
  </article>`;
};
