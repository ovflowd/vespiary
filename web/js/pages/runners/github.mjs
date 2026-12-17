import { ActionButton } from '../../components/buttons.mjs';
import {
  ACTIONS_COLUMN,
  Badge,
  DataTable,
  Entry,
  StateBadge,
  Time,
} from '../../components/ui.mjs';
import { bytes, DASH, duration } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * A link to a job on GitHub. The daemon builds it from validated parts;
 * anything else is not shown as a link.
 *
 * @param {{ job: any }} props - The job
 * @returns {Markup} The link, or a dash
 */
const JobLink = ({ job }) => {
  const url = typeof job?.url === 'string' ? job.url : '';

  if (!url.startsWith('https://github.com/')) {
    return html`${job?.workflow ?? DASH}`;
  }

  return html`<a href=${url} target="_blank" rel="noopener noreferrer"
    >${job.repo}${job.workflow ? ` · ${job.workflow}` : ''}</a
  >`;
};

/**
 * How long a job ran, or has run.
 *
 * @param {any} job - The job
 * @returns {string} The duration
 */
const ranFor = job =>
  job?.startedAt ? duration((job.endedAt ?? Date.now()) - job.startedAt) : DASH;

/**
 * Where a GitHub pool's credential comes from: a git account, its own
 * secret, or none.
 *
 * @param {any} pool - The pool
 * @returns {string} The text
 */
const credentialText = pool => {
  if (pool.options.account) {
    return `git account ${pool.options.account}`;
  }

  return pool.hasSecret ? `set (version ${pool.secretVersion})` : 'none';
};

/**
 * A GitHub pool's scope, runner, problems and warnings.
 *
 * @param {{ pool: any }} props - The pool
 * @returns {Markup} The key-value list
 */
export const GithubFacts = ({ pool }) => {
  const status = pool.status ?? {};
  const until = status.runner?.deprecatesAt;

  return html`<dl class="kv small">
      <${Entry} term="Node">${pool.nodeId}<//>
      <${Entry} term="Scope"><code>${pool.options.scope}</code><//>
      <${Entry} term="Group">${pool.options.group}<//>
      <${Entry} term="Labels"
        >${(pool.options.labels ?? []).join(', ') || DASH}<//
      >
      <${Entry} term="Jobs">${status.busy ?? 0} of ${pool.instances} runners<//>
      <${Entry} term="Runner"
        >${status.runner?.version ?? 'not cached yet'}${
          until ? html` (no jobs after <${Time} at=${until} />)` : ''
        }<//
      >
      <${Entry} term="Credential">${credentialText(pool)}<//>
      <${Entry} term="Problems"
        >${(status.problems ?? []).join(', ') || 'none'}<//
      >
      <${Entry} term="Seen"><${Time} at=${pool.observedAt} /><//>
      ${
        status.lastError
          ? html`<${Entry} term="Last error"
              ><code>${status.lastError}</code><//
            >`
          : null
      }
    </dl>
    ${(pool.warnings ?? []).map(
      (/** @type {string} */ warning) =>
        html`<p class="small"><${Badge} tone="warn">loosened<//> ${warning}</p>`
    )}`;
};

/**
 * A GitHub pool's runners: each slot's runner, its job with a link, how
 * long it has run and its memory, with drain and stop.
 *
 * @param {{ pool: any, run: (action: any, slot?: number) => Promise<void> }}
 * props - The pool, and how to run an action
 * @returns {Markup} The table
 */
export const GithubRunnerTable = ({ pool, run }) =>
  html`<${DataTable}
    caption=${`Runners of ${pool.name}`}
    columns=${['Slot', 'State', 'Runner', 'Job', 'For', 'Memory', ACTIONS_COLUMN]}
  >
    ${(pool.slots ?? []).map((/** @type {any} */ slot) => {
      const status = slot.status ?? {};

      return html`<tr>
        <td>${slot.n}</td>
        <td><${StateBadge} state=${status.state} /></td>
        <td><code>${status.runnerName ?? DASH}</code></td>
        <td><${JobLink} job=${status.job} /></td>
        <td>${ranFor(status.job)}</td>
        <td>${status.memoryBytes ? bytes(status.memoryBytes) : DASH}</td>
        <td class="actions-cell">
          <div class="row-actions">
            ${
              slot.desired === 'running'
                ? html`<${ActionButton}
                    class="small"
                    onClick=${() => run('drain', slot.n)}
                    >Drain<//
                  >`
                : html`<${ActionButton}
                    class="small"
                    onClick=${() => run('start', slot.n)}
                    >Enable<//
                  >`
            }
            ${
              status.state === 'busy'
                ? html`<${ActionButton}
                    class="small danger"
                    onClick=${() => run('stop', slot.n)}
                    >Cancel job<//
                  >`
                : null
            }
          </div>
        </td>
      </tr>`;
    })}
  <//>`;

/**
 * The last jobs a GitHub pool ran.
 *
 * @param {{ jobs: any[] }} props - The jobs, newest first
 * @returns {Markup} The table
 */
export const JobHistory = ({ jobs }) =>
  jobs.length === 0
    ? html`<p class="small">No jobs yet.</p>`
    : html`<${DataTable}
        caption="Recent jobs"
        columns=${['Started', 'Slot', 'Job', 'For', 'Result']}
      >
        ${jobs.slice(0, 20).map(
          job =>
            html`<tr>
              <td><${Time} at=${job.startedAt} /></td>
              <td>${job.slot}</td>
              <td><${JobLink} job=${job} /></td>
              <td>${ranFor(job)}</td>
              <td>
                ${job.result}${job.cancelledBy ? ` (${job.cancelledBy})` : ''}
              </td>
            </tr>`
        )}
      <//>`;
