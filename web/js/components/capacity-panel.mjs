import { useState } from 'preact/hooks';

import { bytes, duration } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { authState } from '../lib/session.mjs';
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
import { Card } from './ui.mjs';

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
 * @property {number} estimate - Admission estimate
 * @property {number} peak - Peak memory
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
 * @param {{pool: CapacityPool}} props - Latest reading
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
            <span class="muted">
              ${typeof job.startedAt !== 'number' ? 'Starting' : duration((pool.at ?? Date.now()) - job.startedAt)}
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
 * @param {{pool: CapacityPool, viewer: string}} props - Latest reading and viewer
 * @returns {Markup} The disclosure
 */
const MemoryByJob = ({ pool, viewer }) => {
  const key = `vespiary.capacity-facts.${viewer}`;
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(key) === 'open';
    } catch {
      return false;
    }
  });
  /** @type {(event: Event & { currentTarget: HTMLDetailsElement }) => void} */
  const onToggle = event => {
    const next = event.currentTarget.open;
    setOpen(next);
    try {
      localStorage.setItem(key, next ? 'open' : 'closed');
    } catch {
      // Storage may be disabled in a private window.
    }
  };
  return html`<${Disclosure}
    open=${open}
    onToggle=${onToggle}
    label="Memory by job"
  >
    <${JobMemory} pool=${pool} />
  <//>`;
};

/**
 * The local node's job pool, slot counts and admission reason.
 * @param {{pool: CapacityPool|null}} props - Latest scheduler reading
 * @returns {Markup} Capacity card
 */
export const CapacityPanel = ({ pool }) => {
  const viewer = authState.value?.user?.person?.id ?? 'local';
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
