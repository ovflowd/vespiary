import { loopStatus } from '../../components/autopilot.mjs';
import { html } from '../../lib/html.mjs';
import { href, jobPath } from '../../lib/router.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @type {Record<string,string>} */
const words = {
  parent: 'Part of',
  followUpOf: 'Follow-up to',
  fixOf: 'Fixes',
  reviewOf: 'Reviews',
  rerunOf: 'Runs again',
  retryOf: 'Retries',
  references: 'Refers to',
  dependsOn: 'Waits for',
};

/** @type {Record<string,string>} */
const trends = { converging: 'going down', diverging: 'going up' };

/** Review and fix jobs repeat the title of the work they belong to.
 * @param {string} title - Job title
 * @returns {string} The subject with review and fix prefixes removed
 */
const subject = title =>
  title.replace(/^(?:(?:Fix|Review|Refresh base for)(?: round \d+)?:? )+/, '');

/**
 * @param {{job:any,edge:any}} props - Current work and one relation
 * @returns {Markup} A link to the related job with its title or short ID
 */
const Target = ({ job, edge }) => {
  const same = subject(edge.title ?? '') === subject(job.title);
  return html`<a href=${href(jobPath(edge.id))}
    >${same || !edge.title ? html`This work · <code>${edge.id.slice(-8)}</code>` : edge.title}</a
  >`;
};

/**
 * What a job row has no room for, one line each.
 * @param {{job:any,relations:any[]}} props - Current work and its relations
 * @returns {Markup} The relationship list with links to related jobs
 */
export const JobMore = ({ job, relations }) => {
  const pilot = job.autopilot;
  const counts = pilot?.counts ?? [];
  return html`<dl class="job-more">
    ${relations.map(
      edge =>
        html`<dt>${words[edge.type] ?? 'Related to'}</dt>
          <dd><${Target} job=${job} edge=${edge} /></dd>`
    )}
    ${
      pilot &&
      html`<dt>Review loop</dt>
        <dd>${loopStatus(pilot)}</dd>`
    }
    ${
      counts.length > 0 &&
      html`<dt>Blockers</dt>
        <dd>
          ${counts.join(' → ')}${counts.length > 1 && html` <span class="muted">${trends[pilot.trend] ?? 'no change'}</span>`}
        </dd>`
    }
  </dl>`;
};
