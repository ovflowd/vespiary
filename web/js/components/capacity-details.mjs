import { useState } from 'preact/hooks';

import { bytes, plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { AgentIcon } from './agent-label.mjs';
import { Entry } from './key-values.mjs';
import { Tooltip } from './tooltip.mjs';
import { Badge } from './ui/badge.mjs';

/** @import {Markup, Tone} from '../types.d.ts' */
/** @import {CapacityPool, CapacityJob} from './capacity-panel.mjs' */

/** @param {CapacityJob} job - Running job
 * @returns {string} Memory use and estimate for the chart and its key
 */
const memoryDetail = job =>
  `${job.title || 'Job'} · ${bytes(job.current)} current / ${bytes(job.estimate)} estimated`;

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

const LEGEND_JOB_LIMIT = 3;

/** @typedef {{label:string,colour:string,detail:string}} LegendItem */

/**
 * @param {LegendItem} segment - Memory category
 * @returns {Markup} Legend swatch with memory details
 */
const legendItem = segment =>
  html`<${Tooltip} key=${segment.label} content=${segment.detail}
    ><span data-colour=${segment.colour}>${segment.label}</span><//
  >`;

/**
 * @param {{jobs:LegendItem[],summary:LegendItem[]}} props - Memory categories
 * @returns {Markup} A wrapping legend with optional job details
 */
const PoolKey = ({ jobs, summary }) => {
  const [expanded, setExpanded] = useState(false);
  const more = jobs.length - LEGEND_JOB_LIMIT;
  return html`<div
    class="row small pool-key"
    role="group"
    aria-label="Memory legend"
  >
    ${jobs.slice(0, LEGEND_JOB_LIMIT).map(legendItem)}
    ${summary.map(legendItem)}
    ${
      more > 0 &&
      html`<button
        type="button"
        class="small ghost"
        aria-expanded=${expanded}
        onClick=${() => setExpanded(!expanded)}
      >
        ${expanded ? 'Show less' : `+${more} more`}
      </button>`
    }
    ${expanded && jobs.slice(LEGEND_JOB_LIMIT).map(legendItem)}
  </div>`;
};

/**
 * Allocate the bar in tenths of a percent without inline styles.
 * @param {{pool:CapacityPool}} props - Pool snapshot
 * @returns {Markup} Usage bar and key
 */
export const PoolBar = ({ pool }) => {
  const jobs = pool.jobs.map((job, index) => ({
    size: job.current ?? 0,
    label: `Job ${index + 1}`,
    colour: colour(index),
    detail: memoryDetail(job),
  }));
  const other = pool.used - jobs.reduce((sum, item) => sum + item.size, 0);
  const summary = [];
  if (other > 0) {
    summary.push({
      size: other,
      label: 'Other usage',
      colour: 'pool-other',
      detail: bytes(other),
    });
  }
  const free = Math.max(0, pool.max - pool.used - pool.reserved);
  summary.push(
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
          ${[...jobs, ...summary].map(segment => {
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
                    ><span role="img" aria-label=${segment.label}></span
                  ><//>
                </td>`
              : null;
          })}
        </tr>
      </tbody>
    </table>
    <${PoolKey} jobs=${jobs} summary=${summary} />`;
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
  if (pool.reason === 'Disk almost full') {
    return { label: 'Disk almost full', tone: 'danger' };
  }
  if (
    pool.reason === 'Paused for memory' ||
    pool.jobs.some(job => job.paused)
  ) {
    return { label: 'Paused for memory', tone: 'warn' };
  }
  if (pool.pressure || pool.reason === 'Memory pressure') {
    return { label: 'Memory pressure', tone: 'danger' };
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
 * What the next job waits for. The badge in the card's header names the state.
 * @param {CapacityPool} pool - Scheduler snapshot
 * @returns {string} The reason, with the memory it lacks
 */
const nextJob = pool => {
  if (pool.pressure) {
    return 'Waits until the memory pressure ends';
  }
  if (pool.reason === 'Job held by its memory limit') {
    return 'Waits for the job at its limit';
  }
  if (!waitingForMemory(pool) || !pool.nextEstimate) {
    const estimate = pool.nextEstimate
      ? `, needs ${bytes(pool.nextEstimate)}`
      : '';
    return `${pool.reason ?? 'Can start now'}${estimate}`;
  }
  const remaining = Math.max(0, pool.max - pool.used - pool.reserved);
  const available =
    pool.free !== undefined && pool.free < remaining
      ? `${bytes(pool.free)} available on the host`
      : `${bytes(remaining)} left in the pool`;
  return `Needs ${bytes(pool.nextEstimate)}, ${available}`;
};

/**
 * A term with its help on hover or a tap.
 * @param {{label:string,help:string,children:Markup}} props - Fact and explanation
 * @returns {Markup} Definition pair
 */
const Fact = ({ label, help, children }) =>
  html`<${Entry}
    term=${html`<${Tooltip} content=${help}><span>${label}</span><//>`}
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
  return html`<span class="pool-index">
      <${Tooltip} content=${memoryDetail(job)}
        ><span data-colour=${colour(index)}>${index + 1}</span><//
      >
      ${job.provider && html`<${AgentIcon} agent=${{ ...job, provider: job.provider }} />`}
    </span>
    ${job.paused ? html`<${Badge} tone="warn" title="Paused for memory">Paused<//>` : null}
    ${job.held ? html`<${Badge} tone="warn" title="Held by its own memory limit, not by a full node">At limit<//>` : null}
    <${JobMeter} job=${job} index=${index} />`;
};

/**
 * @param {{job:CapacityJob,index:number}} props - Job and legend position
 * @returns {Markup} Current memory and its estimate, if available
 */
const JobMeter = ({ job, index }) => {
  if (job.estimate === null) {
    return html`<span class="meter"
      >${job.current === null ? 'No recent reading' : bytes(job.current)}</span
    >`;
  }
  const above = (job.current ?? 0) > job.estimate;
  return html`<${Tooltip} content="Current / estimated memory"
    ><div class="meter" data-colour=${colour(index)}>
      <span
        ><strong class=${above ? 'above' : undefined}
          >${leading(job.current, job.estimate)}</strong
        >
        / ${bytes(job.estimate)}</span
      >
      ${job.current === null ? null : html`<progress aria-label="Current memory relative to estimate" max=${Math.max(1, job.estimate)} value=${Math.min(job.current, job.estimate)}></progress>`}
    </div><//
  >`;
};

/**
 * @param {{pool:CapacityPool}} props - Scheduler snapshot
 * @returns {Markup} Host, admission and enforcement facts
 */
export const PoolFacts = ({ pool }) => {
  const { memory, cpu, limit } = pool.slots;
  const room = Math.max(0, Math.min(memory, cpu, limit));
  return html`<${Fact} label="Next job" help="What the next job waits for."
      >${nextJob(pool)}<//
    >
    ${pool.reason || pool.pressure ? null : html`<${Fact} label="Room for" help=${`${memory} by memory, ${cpu} by CPU and ${limit} by the job limit.`}>${plural(room, 'more job')}<//>`}
    <${Fact} label="Host free" help="Memory available across the whole host."
      >${bytes(pool.hostFree)}, ${bytes(pool.reserve)} kept aside<//
    >
    ${pool.enforcedMax === null ? html`<${Fact} label="Kernel limit" help="Whether the kernel limits the total memory of the jobs.">Not enforced. ${pool.enforcementHint ?? 'Check vespiary-agents.slice.'}<//>` : null}`;
};
