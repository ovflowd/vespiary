import { useState } from 'preact/hooks';

import { bytes } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { AgentIcon } from './agent-label.mjs';
import { Entry } from './key-values.mjs';
import { ListCard } from './list-card.mjs';
import { Tooltip } from './tooltip.mjs';
import { Badge } from './ui.mjs';

/** @import {Markup, Tone} from '../types.d.ts' */
/** @import {CapacityPool, CapacityJob} from './capacity-panel.mjs' */

/** @param {CapacityJob} job - Running job
 * @returns {string} Memory use and estimate for the chart and its key
 */
const memoryDetail = job =>
  `${job.title || job.id} · ${bytes(job.current)} current / ${bytes(job.estimate)} estimated`;

/**
 * Omit a repeated unit without losing precision for small readings.
 * @param {number|null} current - Current bytes
 * @param {number} limit - Comparison bytes
 * @returns {string} Leading figure
 */
export const leading = (current, limit) => {
  const [value, unit] = bytes(current).split(' ');
  return unit && bytes(limit).endsWith(` ${unit}`) ? value : bytes(current);
};

/**
 * Keep each job's colour independent of which segments round down to zero.
 * @param {number} index - Position in the snapshot
 * @returns {string} Palette class
 */
const colour = index => `pool-colour-${index % 8}`;

/**
 * Allocate the bar in tenths of a percent without inline styles.
 * @param {{pool:CapacityPool}} props - Pool snapshot
 * @returns {Markup} Usage bar and key
 */
export const PoolBar = ({ pool }) => {
  const segments = pool.jobs.map((job, index) => ({
    size: job.current ?? 0,
    label: `Job ${index + 1}`,
    colour: colour(index),
    detail: memoryDetail(job),
  }));
  const other = pool.used - segments.reduce((sum, item) => sum + item.size, 0);
  if (other > 0) {
    segments.push({
      size: other,
      label: 'Other usage',
      colour: 'pool-other',
      detail: bytes(other),
    });
  }
  const free = Math.max(0, pool.max - pool.used - pool.reserved);
  segments.push(
    {
      size: pool.reserved,
      label: 'Reserved',
      colour: 'pool-reserved',
      detail: bytes(pool.reserved),
    },
    { size: free, label: 'Free', colour: 'pool-free', detail: bytes(free) }
  );
  let total = 0;
  let previous = 0;
  return html` <table class="capacity-bar" role="presentation">
      <tbody>
        <tr>
          ${segments.map(segment => {
            total += segment.size;
            const end = Math.min(
              1000,
              Math.round((total * 1000) / Math.max(1, pool.max))
            );
            const span = end - previous;
            previous = end;
            return span
              ? html`<td colspan=${span} data-colour=${segment.colour}>
                  <${Tooltip} content=${segment.detail}
                    ><span
                      tabindex="0"
                      role="img"
                      aria-label=${segment.label}
                    ></span
                  ><//>
                </td>`
              : null;
          })}
        </tr>
      </tbody>
    </table>
    <div class="row small pool-key">
      ${segments.map(segment => html`<${Tooltip} content=${segment.detail}><span tabindex="0" data-colour=${segment.colour}>${segment.label}</span><//>`)}
    </div>`;
};

/**
 * A successful lease also carries the candidate estimate.
 * @param {CapacityPool} pool - Scheduler snapshot
 * @returns {boolean} Whether memory blocked admission
 */
const waitingForMemory = pool => pool.reason === 'Insufficient memory';

/**
 * Describe memory health separately from CPU and concurrency constraints.
 * @param {CapacityPool} pool - Scheduler snapshot
 * @returns {{label:string,tone:Tone}} Header status
 */
const health = pool => {
  if (
    pool.reason === 'Paused for memory' ||
    pool.jobs.some(job => job.paused)
  ) {
    return { label: 'Paused for memory', tone: 'warn' };
  }
  if (pool.pressure || pool.reason === 'Memory pressure') {
    return { label: 'Pressure', tone: 'danger' };
  }
  if (waitingForMemory(pool)) {
    return { label: 'Waiting for memory', tone: 'warn' };
  }
  if (pool.jobs.some(job => job.held)) {
    return { label: 'Job at its limit', tone: 'warn' };
  }
  return { label: 'Healthy', tone: 'ok' };
};

/**
 * @param {{pool:CapacityPool}} props - Scheduler snapshot
 * @returns {Markup} Admission status badge
 */
export const AdmissionBadge = ({ pool }) => {
  if (waitingForMemory(pool)) {
    return html`<${Badge} tone="warn">Waiting for memory<//>`;
  }
  const pressure = pool.pressure || pool.reason === 'Memory pressure';
  const tone = pool.reason ? 'warn' : 'ok';
  return html`<${Badge} tone=${pressure ? 'danger' : tone}
    >${pressure ? 'Memory pressure' : (pool.reason ?? 'Ready to admit')}<//
  >`;
};

/**
 * Explain which guard blocks the next launch.
 * @param {{pool:CapacityPool}} props - Scheduler snapshot
 * @returns {Markup} Admission decision
 */
const Admission = ({ pool }) => {
  const remaining = Math.max(0, pool.max - pool.used - pool.reserved);
  const hostLimited = pool.free !== undefined && pool.free < remaining;
  const available = hostLimited
    ? `${bytes(pool.free)} available on the host`
    : `${bytes(remaining)} left in the pool`;
  const detail =
    waitingForMemory(pool) && pool.nextEstimate
      ? `needs ${bytes(pool.nextEstimate)}, ${available}`
      : null;
  return html`<${AdmissionBadge} pool=${pool} />${detail}`;
};

/**
 * Provide label help on focus, tap or hover.
 * @param {{label:string,help:string,children:Markup}} props - Fact and explanation
 * @returns {Markup} Definition pair
 */
const Fact = ({ label, help, children }) =>
  html`<${Entry}
    term=${html`<${Tooltip} content=${help}><span tabindex="0">${label}</span><//>`}
    >${children}<//
  >`;

/**
 * @param {{pool:CapacityPool}} props - Scheduler snapshot
 * @returns {Markup} Pool status
 */
export const PoolStatus = ({ pool }) => {
  const status = health(pool);
  return html`<${Badge} tone=${status.tone}>${status.label}<//>`;
};

/**
 * @param {{job:CapacityJob,index:number}} props - Job and legend position
 * @returns {Markup} Job identity and memory usage
 */
export const JobUsage = ({ job, index }) => {
  const above = (job.current ?? 0) > job.estimate;
  return html`<span class="pool-index">
      <${Tooltip} content=${memoryDetail(job)}
        ><span tabindex="0" data-colour=${colour(index)}>${index + 1}</span><//
      >
      ${job.provider && html`<${AgentIcon} agent=${{ ...job, provider: job.provider }} />`}
    </span>
    ${job.paused ? html`<${Badge} tone="warn" title="Paused for memory">Paused<//>` : null}
    ${job.held ? html`<${Badge} tone="warn" title="Held by its own memory limit, not by a full node">At limit<//>` : null}
    <${Tooltip} content="Current / estimated memory" toggleOnClick=${false}
      ><div tabindex="0" class="meter" data-colour=${colour(index)}>
        <span
          ><strong class=${above ? 'above' : undefined}
            >${leading(job.current, job.estimate)}</strong
          >
          / ${bytes(job.estimate)}</span
        >
        ${job.current === null ? null : html`<progress aria-label="Current memory relative to estimate" max=${Math.max(1, job.estimate)} value=${Math.min(job.current, job.estimate)}></progress>`}
      </div><//
    > `;
};

/**
 * Compare actual consumption to the scheduler's estimate.
 * @param {{pool:CapacityPool,children?:Markup}} props - Visible jobs and sample time
 * @returns {Markup} Running jobs
 */
export const RunningJobs = ({ pool, children }) => {
  const [expanded, setExpanded] = useState(false);
  const many = pool.jobs.length > 6;
  const actions = many
    ? html`<button
        class="small"
        aria-expanded=${expanded}
        onClick=${() => setExpanded(!expanded)}
      >
        ${expanded ? 'Show less' : `View all ${pool.jobs.length}`}
      </button>`
    : null;
  return html`<${ListCard}
    title="Running jobs"
    count=${pool.jobs.length}
    actions=${actions}
  >
    ${
      pool.jobs.length
        ? html`<ol
            class=${many && !expanded ? 'pool-jobs limited small' : 'pool-jobs small'}
          >
            ${children}
          </ol>`
        : html`<span class="small muted">No jobs running</span>`
    }
  <//>`;
};

/**
 * @param {{pool:CapacityPool}} props - Scheduler snapshot
 * @returns {Markup} Host, admission and enforcement facts
 */
export const PoolFacts = ({ pool }) => html`
  <${Fact} label="Host free" help="Memory available across the whole host."
    >${bytes(pool.hostFree)}<//
  >
  <${Fact}
    label="Host reserve"
    help="Memory kept aside for the host and other services."
    >${bytes(pool.reserve)}<//
  >
  <${Fact}
    label="Slots by memory / CPU / limit"
    help="Additional jobs allowed by each constraint, in order."
    >${pool.slots.memory} / ${pool.slots.cpu} / ${pool.slots.limit}<//
  >
  <${Fact} label="Admission" help="What currently limits the next job launch."
    ><${Admission} pool=${pool}
  /><//>
  <${Fact}
    label="Kernel limit"
    help="Whether the kernel limits total job memory."
  >
    ${pool.enforcedMax === null ? html`<${Badge} tone="warn">Not enforced<//>` : html`<${Badge} tone="ok">Enforced by systemd slice<//>`}
  <//>
`;
