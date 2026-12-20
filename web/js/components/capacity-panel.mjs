import { bytes } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { Entry, KeyValues } from './key-values.mjs';
import { JobTitle } from './truncated-text.mjs';
import { Card } from './ui.mjs';

/** @import {Markup} from '../types.d.ts' */

/**
 * @typedef {object} CapacityJob
 * @property {string} id - Job id
 * @property {string} [title] - Visible job title
 * @property {number|null} current - Current memory bytes
 * @property {number} estimate - Admission estimate
 * @property {number} peak - Peak memory
 * @property {boolean} paused - Whether the job is frozen
 */

/**
 * @typedef {object} CapacityPool
 * @property {number} max - Pool maximum
 * @property {number} used - Memory charged to the pool
 * @property {number} reserved - Memory reserved for ramp-up
 * @property {number} reserve - Host reserve
 * @property {number} hostFree - Current host headroom
 * @property {string|null} [enforcementHint] - How to check the slice
 * @property {number|null} enforcedMax - Kernel limit
 * @property {string|null} reason - Next admission constraint
 * @property {number|null} [nextEstimate] - Reservation of the waiting job
 * @property {{memory:number,cpu:number,limit:number}} slots - Extra slots
 * @property {CapacityJob[]} jobs - Visible jobs
 */

/**
 * Render a segmented 100-column bar without inline styles.
 * @param {{pool: CapacityPool}} props - Pool snapshot
 * @returns {Markup} Usage bar
 */
const PoolBar = ({ pool }) => {
  let total = 0;
  let previous = 0;
  const segments = pool.jobs.map(job => job.current ?? 0);
  const other = Math.max(
    0,
    pool.used - segments.reduce((sum, size) => sum + size, 0)
  );
  const spans = [...segments, other + pool.reserved].map(size => {
    total += size;
    const end = Math.min(
      100,
      Math.round((total * 100) / Math.max(1, pool.max))
    );
    const columns = end - previous;
    previous = end;
    return columns;
  });
  return html`<table class="capacity-bar" aria-hidden="true">
    <colgroup>
      <col span="100" />
    </colgroup>
    <tbody>
      <tr>
        ${spans.map((span, index) => {
          if (span <= 0) {
            return null;
          }
          return index < segments.length
            ? html`<td key=${index} colspan=${span} class="capacity-job"></td>`
            : html`<td
                key=${index}
                colspan=${span}
                class="capacity-reserved"
              ></td>`;
        })}
        ${previous < 100 ? html`<td colspan=${100 - previous}></td>` : null}
      </tr>
    </tbody>
  </table>`;
};

/**
 * The local node's job pool, slot counts and admission reason.
 * @param {{pool: CapacityPool|null}} props - Latest scheduler reading
 * @returns {Markup} Capacity card
 */
export const CapacityPanel = ({ pool }) =>
  html`<${Card} title="Capacity">
    ${
      pool
        ? html`
            <p class="small">
              ${bytes(pool.used)} used of ${bytes(pool.max)} ·
              ${bytes(pool.reserved)} reserved
            </p>
            <${PoolBar} pool=${pool} />
            <${KeyValues}>
              <${Entry} term="Host free">${bytes(pool.hostFree)}<//>
              <${Entry} term="Host reserve">${bytes(pool.reserve)}<//>
              <${Entry} term="Slots by memory / CPU / limit"
                >${pool.slots.memory} / ${pool.slots.cpu} /
                ${pool.slots.limit}<//
              >
              <${Entry} term="Admission">${pool.reason ?? 'Ready to admit'}<//>
              ${pool.nextEstimate ? html`<${Entry} term="Next job estimate">${bytes(pool.nextEstimate)}<//>` : null}
              ${pool.enforcedMax === null ? html`<${Entry} term="Pool enforcement">Slice unavailable. ${pool.enforcementHint ?? 'Check vespiary-agents.slice.'}<//>` : null}
            <//>
            ${
              pool.jobs.length
                ? html`<ul class="bar-list small">
                    ${pool.jobs.map(
                      job =>
                        html`<li key=${job.id}>
                          <${JobTitle}
                            job=${job}
                            href=${href(jobPath(job.id))}
                          />
                          <span class="muted">
                            · ${bytes(job.current)} current ·
                            ${bytes(job.estimate)}
                            estimated${job.paused ? ' · Paused for memory' : ''}</span
                          >
                        </li>`
                    )}
                  </ul>`
                : null
            }
          `
        : html`<p class="muted small">
            Capacity measurements are unavailable.
          </p>`
    }
  <//>`;
