import { bytes, duration, pct, plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { jobsText, nodeMetrics } from '../lib/node-stats.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { jobRowTime } from '../lib/row-times.mjs';
import { JobActions } from './job-actions.mjs';
import { PriorityBadge } from './job-priority.mjs';
import { Entry, KeyValues } from './key-values.mjs';
import { ListCard } from './list-card.mjs';
import { JobModelButton } from './model-picker.mjs';
import { Tooltip } from './tooltip.mjs';
import { JobTitle } from './truncated-text.mjs';
import { TunnelBadge, tunnelDropped } from './tunnel-status.mjs';
import { Badge } from './ui/badge.mjs';
import { Meter } from './ui/meter.mjs';
import { Time } from './ui/time.mjs';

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
  const free =
    metrics.diskTotal && metrics.diskUsed !== null
      ? `${bytes(metrics.diskTotal - metrics.diskUsed)} free of ${bytes(metrics.diskTotal)}`
      : null;
  const where = [metrics.diskMount, free].filter(Boolean).join(' · ');

  return where
    ? html`<${Tooltip} content=${where}>
        <span class="meter-detail">${pct(metrics.diskPct)}</span>
      <//>`
    : pct(metrics.diskPct);
};

/**
 * The bars of what a node measures. One it does not report is left out.
 *
 * @param {{ metrics: NodeMetrics }} props - Its metrics
 * @returns {Markup} The meters
 */
const NodeMeters = ({ metrics }) =>
  [
    {
      label: metrics.cores ? `CPU (${metrics.cores} cores)` : 'CPU',
      value: metrics.cpuPct,
    },
    {
      label: 'Memory',
      value: metrics.memPct,
      detail: usedOf(metrics.memUsed, metrics.memTotal),
    },
    {
      label: 'Disk',
      value: metrics.diskPct,
      detail: html`<${DiskDetail} metrics=${metrics} />`,
    },
  ]
    .filter(({ value }) => typeof value === 'number')
    .map(meter => html`<${Meter} key=${meter.label} ...${meter} />`);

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
      >Asleep<//
    >`;
  }

  return html`<${Badge} tone="ok">Online<//>`;
};

/**
 * Whether a node's lost tunnel is the news about it: one that is out of touch
 * altogether says that instead.
 *
 * @param {any} node - The node
 * @returns {boolean} True when it replaces "Online"
 */
const tunnelDown = node => node.health !== 'stale' && tunnelDropped(node);

/**
 * Whether the header's "Tunnel down" says all there is about a node's tunnel.
 * It does not when the primary's SSH connection to the node is why.
 *
 * @param {any} node - The node
 * @returns {boolean} True when the tunnel's own entry would only repeat it
 */
const tunnelSaid = node =>
  tunnelDown(node) && (!node.forward || node.forward.state === 'connected');

/**
 * What a satellite's primary sets for its jobs. The node's own settings may be
 * stricter, so this never says that it is what holds.
 *
 * @param {any} rules - The rules, in the shape of the settings
 * @returns {string} The limits and the command gate
 */
const rulesText = ({ security: { gate }, messaging, swarm }) => {
  const { timeoutSec } = messaging.approvals;
  const patterns = gate.extraAsk.length + gate.extraDeny.length;

  const parts = [
    `jobs stop after ${plural(swarm.jobTimeoutMin, 'minute')}`,
    `approvals expire after ${timeoutSec % 60 ? plural(timeoutSec, 'second') : plural(timeoutSec / 60, 'minute')}`,
    `command gate ${gate.enabled ? 'on' : 'off'}`,
    ...(patterns ? [plural(patterns, 'extra gate pattern')] : []),
  ];

  return `The primary sets: ${parts.join(', ')}. Where this node's own settings are stricter, they hold.`;
};

/**
 * Whose rules a satellite's jobs follow. Its own dashboard has the primary's
 * at hand; the primary knows only what the satellite reports.
 *
 * @param {{ node: any }} props - The node
 * @returns {Markup} The entry, or nothing for nodes that share the settings
 */
const RulesEntry = ({ node }) => {
  if (node.role !== 'satellite') {
    return null;
  }

  const { primaryRules, stats } = node;
  let text = 'From the primary';
  let detail = primaryRules && rulesText(primaryRules);

  if (stats?.rulesProblem) {
    text = 'Not applied';
    detail = null;
  } else if (primaryRules === null) {
    text = 'Only its own';
    detail = 'The primary sends none. Update it if its version is older.';
  } else if (!primaryRules && stats?.rulesProblem === undefined) {
    text = 'Checks and Git hooks only';
    detail =
      "This version does not take the primary's command rules, approval timeout and time limit. Update the node.";
  }

  return html`<${Entry} term="Rules"
    >${
      detail
        ? html`<${Tooltip} content=${detail}
            ><span class="meter-detail">${text}</span><//
          >`
        : text
    }<//
  >`;
};

/**
 * A drained node takes no new jobs. It is still draining while some run on
 * it; with none left, that word would read as if it hung.
 *
 * @param {{ node: any }} props - A drained node and the jobs it holds
 * @returns {Markup} The badge
 */
const DrainBadge = ({ node }) =>
  html`<${Badge} tone="warn" detail="Takes no new jobs until you choose Resume"
    >${node.jobs?.length ? 'Draining' : 'Drained'}<//
  >`;

/**
 * Leader, draining, build and reachability badges of a node, after any its
 * page adds. A node whose tunnel is down says so instead of being online.
 *
 * @param {{ node: any, status?: Markup }} props - The node, and badges of
 * the page's own
 * @returns {Markup} The badges
 */
const NodeBadges = ({ node, status }) =>
  html`<div class="row node-badges">
    ${status}
    ${node.leader ? html`<${Badge} tone="info" plain=${true}>Leader<//>` : null}
    ${node.draining ? html`<${DrainBadge} node=${node} />` : null}
    ${runsNoJobs(node) ? html`<${Badge} plain=${true} detail="Agents are off on this node">No jobs<//>` : null}
    ${
      node.sameBuild === false
        ? html`<${Badge}
            tone="warn"
            detail="Runs different code from this node, even if the version is the same."
            >Other build<//
          >`
        : null
    }
    ${tunnelDown(node) ? html`<${Badge} tone="warn" detail="Out of reach from here until its tunnel reconnects">Tunnel down<//>` : html`<${HealthBadge} health=${node.health} />`}
  </div>`;

/**
 * The room a node has for jobs, as its scheduler last read it.
 *
 * @param {{ node: any }} props - The node
 * @returns {Markup} The entries, or nothing for a node without a scheduler
 * reading to expect
 */
const PoolReadings = ({ node }) => {
  const { pool } = node;
  if (pool === undefined || (pool === null && runsNoJobs(node))) {
    return null;
  }
  if (pool === null) {
    return html`<${Entry} term="Host free">No recent reading<//>`;
  }
  return html`<${Entry} term="Host free"
      >${bytes(pool.hostFree)}, ${bytes(pool.reserve)} kept aside<//
    >
    <${Entry} term="Kernel limit"
      >${pool.enforcedMax === null ? 'Not enforced' : bytes(pool.enforcedMax)}<//
    >`;
};

/**
 * What a node reports besides its meters: only what it knows.
 *
 * @param {{ node: any, headed?: boolean }} props - The node, and whether a
 * header above already says that its tunnel is down
 * @returns {Markup} The entries of a key-value list
 */
export const NodeReadings = ({ node, headed }) => {
  const metrics = nodeMetrics(node.stats);
  const load = metrics.load.filter(value => value !== null);

  return html`<${PoolReadings} node=${node} />
    ${load.length ? html`<${Entry} term="Load">${load.map(value => value.toFixed(2)).join(' · ')}<//>` : null}
    ${metrics.tempC === null ? null : html`<${Entry} term="Temperature">${Math.round(metrics.tempC)} °C<//>`}
    ${metrics.uptimeSec === null ? null : html`<${Entry} term="Uptime">${duration(metrics.uptimeSec * 1000)}<//>`}
    ${
      metrics.delayMs === null
        ? null
        : html`<${Entry} term="Response delay"
            ><${Tooltip}
              content=${`How long requests waited for the daemon over the last 10 seconds: ${metrics.delayMs} ms for the slowest 1%, ${metrics.delayMaxMs} ms at most.`}
              ><span class="meter-detail">${metrics.delayMs} ms</span><//
            ><//
          >`
    }
    ${node.lastSeenAt ? html`<${Entry} term="Last seen"><${Time} at=${node.lastSeenAt} /><//>` : null}
    ${node.tunnel && !(headed && tunnelSaid(node)) ? html`<${Entry} term="Tunnel"><${TunnelBadge} tunnel=${node.tunnel} health=${node.health} forward=${node.forward} /><//>` : null}
    <${RulesEntry} node=${node} />
    ${node.stats?.agentUser === false ? html`<${Entry} term="Agent user">None, so no Git hooks<//>` : null}
    ${node.labels?.length ? html`<${Entry} term="Labels">${node.labels.join(', ')}<//>` : null}`;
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
            ><${JobModelButton} key=${job.id} job=${job} reload=${reload} />
            <span class="nowrap"
              ><${PriorityBadge} priority=${job.priority} />
              <${Time} ...${jobRowTime(job)} /></span
          ></span>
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
 * @param {{ node: any, brief?: boolean, reload?: () => void, status?: Markup, children?: Markup }} props - The
 * node, `brief` for its state, meters and number of jobs only, badges of the
 * page's own for its header, and the sections below the stats (chart,
 * capabilities, actions)
 * @returns {Markup} The card
 */
export const NodeCard = ({ node, brief, reload, status, children }) => {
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
      ${typeof node.stats?.rulesProblem === 'string' ? html`<p role="alert">Takes no jobs: it cannot apply the primary's rules. ${node.stats.rulesProblem}</p>` : null}
      ${typeof node.stats?.eventLoop?.cause === 'string' ? html`<p role="alert">Slow to respond. ${node.stats.eventLoop.cause}</p>` : null}
      <${NodeMeters} metrics=${metrics} />
      <${KeyValues} small>
        <${Entry} term="Jobs">${jobsText(node, jobs.length)}<//>
        ${brief ? null : html`<${NodeReadings} node=${node} headed />`}
      <//>
      ${
        jobs.length && !brief
          ? html`<${ListCard} title="Running jobs" count=${jobs.length}>
              <${ActiveJobList}
                label=${`Jobs on ${node.name}`}
                jobs=${jobs}
                reload=${reload}
              />
            <//>`
          : null
      }
    </div>
    ${children}
  </article>`;
};
