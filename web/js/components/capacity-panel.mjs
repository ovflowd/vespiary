import { useState } from 'preact/hooks';

import { bytes, duration } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { authState } from '../lib/session.mjs';
import { readPreference, writePreference } from '../lib/storage.mjs';
import {
  PoolFacts,
  JobUsage,
  PoolBar,
  PoolStatus,
  leading,
} from './capacity-details.mjs';
import { Disclosure } from './disclosure.mjs';
import { KeyValues } from './key-values.mjs';
import { JobTitle } from './truncated-text.mjs';
import { Badge } from './ui/badge.mjs';
import { Card } from './ui/card.mjs';

/** @import {Markup} from '../types.d.ts' */

/**
 * @typedef {object} CapacityJob
 * @property {string} id - Job id
 * @property {string} [title] - Visible job title
 * @property {string} [provider] - Provider id
 * @property {string|null} [model] - Model name
 * @property {string|null} [effort] - Selected effort
 * @property {string|null} [accountId] - Configured provider account
 * @property {string|null} [leaseNode] - Node running the job
 * @property {number|null} [startedAt] - Launch time
 * @property {number|null} current - Current memory bytes
 * @property {string} [nodeName] - Host name
 * @property {number|null} estimate - Admission estimate
 * @property {number} [peak] - Peak memory
 * @property {boolean} paused - Whether the job is frozen
 * @property {boolean} [held] - Whether its own soft limit slows it down
 */

/**
 * @typedef {object} CapacityPool
 * @property {number} [at] - Sample time
 * @property {boolean} [pressure] - Active pressure guard
 * @property {number} [free] - Headroom after host and pool guards
 * @property {number} max - Pool maximum
 * @property {number} used - Memory charged to the pool
 * @property {number} reserved - Memory reserved for ramp-up
 * @property {number} reserve - Host reserve
 * @property {number} hostFree - Current host headroom
 * @property {string|null} [enforcementHint] - How to check the slice
 * @property {number|null} enforcedMax - Kernel limit
 * @property {string|null} reason - Next admission constraint
 * @property {number|null} [nextEstimate] - Reservation of the candidate job
 * @property {{memory:number,cpu:number,limit:number}} slots - Extra slots
 * @property {CapacityJob[]} jobs - Visible jobs
 */

/** How many jobs show before "View all". */
const JOBS_SHOWN = 6;

/**
 * Compare each job's memory to the scheduler's estimate.
 * @param {{pool: Pick<CapacityPool,"jobs"|"at">}} props - Latest reading
 * @returns {Markup} The jobs, the first of them until asked for all
 */
const JobMemory = ({ pool }) => {
  const [all, setAll] = useState(false);
  const jobs = all ? pool.jobs : pool.jobs.slice(0, JOBS_SHOWN);
  return html`<ol class="pool-jobs small">
      ${jobs.map(
        (job, index) =>
          html`<li key=${job.id}>
            <${JobTitle} job=${job} href=${href(jobPath(job.id))} />
            <span class=${job.nodeName ? 'muted node-name' : 'muted'}>
              ${job.nodeName ?? (typeof job.startedAt !== 'number' ? 'Starting' : duration((pool.at ?? Date.now()) - job.startedAt))}
            </span>
            <${JobUsage} job=${job} index=${index} />
          </li>`
      )}
    </ol>
    ${pool.jobs.length > JOBS_SHOWN ? html`<button class="small" aria-expanded=${all} onClick=${() => setAll(!all)}>${all ? 'Show less' : `View all ${pool.jobs.length}`}</button>` : null}`;
};

/**
 * What each job uses, folded away because the jobs themselves are listed
 * beside the card. The browser remembers whether the person opened it.
 *
 * @param {{pool: Pick<CapacityPool,"jobs"|"at">, viewer: string}} props - Latest reading and viewer
 * @returns {Markup} The disclosure
 */
const MemoryByJob = ({ pool, viewer }) => {
  const key = `vespiary.capacity-facts.${viewer}`;
  const [open, setOpen] = useState(() => readPreference(key) === 'open');
  /** @type {(event: Event & { currentTarget: HTMLDetailsElement }) => void} */
  const onToggle = event => {
    const next = event.currentTarget.open;
    setOpen(next);
    writePreference(key, next ? 'open' : 'closed');
  };
  return html`<${Disclosure}
    open=${open}
    onToggle=${onToggle}
    label="Memory by job"
  >
    <${JobMemory} pool=${pool} />
  <//>`;
};

/** @typedef {{name:string,offline:boolean,draining:boolean,agents:boolean,running:number,limit:number|null,limitReason?:'paused'|'runners'|null,pool:Pick<CapacityPool,'max'|'used'|'free'|'enforcedMax'|'reason'|'pressure'>|null,jobs:CapacityJob[]}} CapacityNode */

/** Why a node has no job slot, by the reason the server names. */
const NO_SLOTS = { paused: 'Paused', runners: 'Runners take every slot' };

/** @param {CapacityNode} node - One scheduler
 * @returns {string|null} What keeps a job off it, empty where the server does
 * not say, or null when it can take one */
function constraint(node) {
  if (node.offline) {
    return 'Offline';
  }
  if (node.draining) {
    return 'Drained';
  }
  if (!node.agents) {
    return 'Agents off';
  }
  if (node.limit === 0) {
    return node.limitReason ? NO_SLOTS[node.limitReason] : '';
  }
  if (node.limit !== null && node.running >= node.limit) {
    return 'Job limit';
  }
  if (!node.pool || node.limit === null) {
    return 'Unknown';
  }
  if (node.pool.pressure) {
    return 'Memory pressure';
  }
  if (node.pool.free === 0 || node.pool.used >= node.pool.max) {
    return 'Insufficient memory';
  }
  return node.pool.reason === 'Concurrent job limit'
    ? 'Job limit'
    : node.pool.reason;
}

/**
 * @param {{node:CapacityNode}} props - Node and its last fresh reading
 * @returns {Markup} Markup for the row, or no content when hidden.
 */
function NodeRow({ node }) {
  const { name, offline, running, limit } = node;
  const pool = offline ? null : node.pool;
  const reason = constraint(node);
  return html`<li>
    <div class="row">
      <strong>${name}</strong>
      ${reason && reason !== 'Unknown' && html`<span>${reason}</span>`}
      ${pool?.enforcedMax === null && html`<${Badge} tone="warn">Not enforced<//>`}
      ${!offline && html`<span class="node-count">${running} of ${limit ?? 'unknown'} jobs</span>`}
    </div>
    ${
      pool
        ? html`<div class="row">
            <progress
              aria-label=${`Memory on ${name}`}
              value=${pool.used}
              max=${Math.max(1, pool.max)}
            ></progress>
            <span>${leading(pool.used, pool.max)} of ${bytes(pool.max)}</span>
          </div>`
        : !offline && html`<span class="muted">No recent reading</span>`
    }
  </li>`;
}

/**
 * @param {{nodes:CapacityNode[],viewer:string}} props - All schedulers
 * @returns {Markup} Markup for “Capacity”, or no content when hidden.
 */
function ClusterCapacity({ nodes, viewer }) {
  const reasons = new Set(nodes.map(constraint));
  const ready = reasons.has(null);
  const unknown = !ready && reasons.has('Unknown');
  const jobs = nodes.flatMap(node =>
    node.offline
      ? []
      : (node.jobs ?? []).map(job => ({
          ...job,
          nodeName: node.name,
          leaseNode: null,
        }))
  );
  const waiting = unknown ? 'Unknown' : 'Waiting';
  const label = ready ? 'Available' : waiting;
  const why = unknown ? 'Missing capacity readings' : 'No node can take a job';
  return html`<${Card}
    class="capacity"
    title="Capacity"
    actions=${html`<${Badge} tone=${ready ? 'ok' : 'warn'}>${label}<//>`}
  >
    <p class="small">Next job · ${ready ? 'Can start now' : why}</p>
    <ul class="node-pools small" tabindex="0" aria-label="Capacity by node">
      ${nodes.map(node => html`<${NodeRow} node=${node} />`)}
    </ul>
    ${jobs.length ? html`<${MemoryByJob} key=${viewer} viewer=${viewer} pool=${{ jobs }} />` : null}
  <//>`;
}

/**
 * Cluster capacity or the detailed local pool.
 * @param {{pool: CapacityPool|null,nodes?:CapacityNode[]}} props - Latest scheduler reading
 * @returns {Markup} Capacity card
 */
export const CapacityPanel = ({ pool, nodes = [] }) => {
  const viewer = authState.value?.user?.person?.id ?? 'local';
  if (nodes.length > 1) {
    return html`<${ClusterCapacity} nodes=${nodes} viewer=${viewer} />`;
  }
  return html`<${Card}
    class="capacity"
    title="Capacity"
    actions=${pool && html`<${PoolStatus} pool=${pool} />`}
  >
    ${
      pool
        ? html`
            <div class="row pool-summary">
              <strong
                >${leading(pool.used, pool.max)} of ${bytes(pool.max)} in
                use</strong
              ><span class="small muted">${bytes(pool.reserved)} reserved</span>
            </div>
            <${PoolBar} pool=${pool} />
            <${KeyValues} class="pool-facts" small
              ><${PoolFacts} pool=${pool}
            /><//>
            ${pool.jobs.length ? html`<${MemoryByJob} key=${viewer} viewer=${viewer} pool=${pool} />` : null}
          `
        : html`<p class="muted small">
            Capacity measurements are unavailable.
          </p>`
    }
  <//>`;
};
