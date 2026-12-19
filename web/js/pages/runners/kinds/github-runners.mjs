import { ActionButton } from '../../../components/buttons.mjs';
import { Icon } from '../../../components/icons.mjs';
import { PagingFooter, useWindowedList } from '../../../components/paging.mjs';
import { ActionsCell } from '../../../components/row-actions.mjs';
import { Skeleton } from '../../../components/skeleton.mjs';
import {
  ACTIONS_COLUMN,
  DataTable,
  ErrorNotice,
  StateBadge,
  Time,
} from '../../../components/ui.mjs';
import { api } from '../../../lib/api.mjs';
import { bytes, DASH, duration } from '../../../lib/format.mjs';
import { useResource } from '../../../lib/hooks.mjs';
import { html } from '../../../lib/html.mjs';
import { DrainButton } from '../slots.mjs';

/** @import { Markup } from '../../../types.d.ts' */
/** @import { UnitsProps } from '../types.d.ts' */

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
 * What a GitHub pool's card shows besides the node and desired state: its
 * scope, labels, runner version, credential and problems.
 *
 * @param {any} pool - The pool
 * @returns {[string, Markup][]} The facts
 */
export const githubFacts = pool => {
  const status = pool.status ?? {};
  const until = status.runner?.deprecatesAt;

  return [
    ['Scope', html`<code>${pool.options.scope}</code>`],
    ['Group', pool.options.group],
    ['Labels', (pool.options.labels ?? []).join(', ') || DASH],
    ['Jobs', `${status.busy ?? 0} of ${pool.instances} runners`],
    [
      'Runner',
      html`${status.runner?.version ?? 'not cached yet'}${
        until ? html` (no jobs after <${Time} at=${until} />)` : ''
      }`,
    ],
    ['Credential', credentialText(pool)],
    ['Problems', (status.problems ?? []).join(', ') || 'none'],
  ];
};

/**
 * A GitHub pool's runners: each slot's runner, its job with a link, how
 * long it has run and its memory, with drain and cancel.
 *
 * @param {UnitsProps} props - The pool and how to run an action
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
        <${ActionsCell}>
          <${DrainButton} slot=${slot} run=${run} />
          ${
            status.state === 'busy'
              ? html`<${ActionButton}
                  class="small danger"
                  onClick=${() => run('stop', slot.n)}
                  ><${Icon} name="stop" />Cancel job<//
                >`
              : null
          }
        <//>
      </tr>`;
    })}
  <//>`;

/**
 * The last jobs a GitHub pool ran.
 *
 * @param {{ jobs: any[] }} props - The jobs, newest first
 * @returns {Markup} The table
 */
export const JobHistory = ({ jobs }) => {
  const { items, paging } = useWindowedList(jobs, '', 20);
  return jobs.length === 0
    ? html`<p class="small">No jobs yet.</p>`
    : html`<${DataTable}
          caption="Recent jobs"
          columns=${['Started', 'Slot', 'Job', 'For', 'Result']}
        >
          ${items.map(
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
          )} <//
        >${paging ? html`<${PagingFooter} paging=${paging} />` : null}`;
};

/**
 * A GitHub pool's recent jobs, from the pool's own route.
 *
 * @param {{ pool: any }} props - The pool
 * @returns {Markup} The history
 */
export const GithubJobs = ({ pool }) => {
  const detail = useResource(
    signal => api.get(`/runners/${encodeURIComponent(pool.name)}`, { signal }),
    [pool.name, pool.observedAt]
  );

  if (detail.loading) {
    return html`<${Skeleton} />`;
  }
  if (detail.error) {
    return html`<${ErrorNotice}
      error=${detail.error}
      retry=${detail.reload}
    />`;
  }
  return html`<${JobHistory} jobs=${detail.data?.jobs ?? []} />`;
};
