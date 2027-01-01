import { ActionButton } from '../../../components/buttons/action-button.mjs';
import { Icon } from '../../../components/icons.mjs';
import { ActionsCell } from '../../../components/row-actions.mjs';
import { RowCards } from '../../../components/row-cards.mjs';
import {
  ACTIONS_COLUMN,
  SELECT_COLUMN,
} from '../../../components/ui/data-table.mjs';
import { StateBadge } from '../../../components/ui/state-badge.mjs';
import { Time } from '../../../components/ui/time.mjs';
import { bytes, DASH, duration } from '../../../lib/format.mjs';
import { html } from '../../../lib/html.mjs';
import { useNames } from '../../system/names.mjs';
import { DrainButton, UnitCell } from '../slots.mjs';

/** @import { Markup } from '../../../types.d.ts' */
/** @import { UnitsProps } from '../types.d.ts' */

/**
 * A link to a job on GitHub. The daemon builds it from validated parts;
 * anything else is not shown as a link.
 *
 * @param {{ job: any }} props - The job
 * @returns {Markup} The link, or a dash
 */
export const JobLink = ({ job }) => {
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
export const ranFor = job =>
  job?.startedAt ? duration((job.endedAt ?? Date.now()) - job.startedAt) : DASH;

/**
 * Where a GitHub pool's credential comes from: a git account, its own
 * secret, or none.
 *
 * @param {{ pool: any }} props - The pool
 * @returns {Markup} The text
 */
const Credential = ({ pool }) => {
  const { account } = pool.options;
  const names = useNames([account ?? null]);
  if (account) {
    return `Git account ${names.get(account) ?? ''}`;
  }

  return pool.hasSecret ? `Set (version ${pool.secretVersion})` : 'None';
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
      html`${status.runner?.version ?? 'Not cached yet'}${
        until ? html` (no jobs after <${Time} at=${until} />)` : ''
      }`,
    ],
    ['Credential', html`<${Credential} pool=${pool} />`],
    ['Problems', (status.problems ?? []).join(', ') || 'None'],
  ];
};

/**
 * A GitHub pool's runners: each slot's runner, its job with a link, how
 * long it has run and its memory, with drain and cancel.
 *
 * @param {UnitsProps} props - The pool and how to run an action
 * @returns {Markup} The table
 */
export const GithubRunnerTable = props => {
  const { pool, run } = props;
  return html`<${RowCards}
    card
    caption=${`Runners of ${pool.name}`}
    columns=${[props.active ? SELECT_COLUMN : null, 'Slot', 'State', 'Runner', 'Job', 'For', { label: 'Memory', class: 'wide-only' }, ACTIONS_COLUMN]}
  >
    ${(pool.slots ?? []).map((/** @type {any} */ slot) => {
      const status = slot.status ?? {};

      return html`<tr>
        ${props.active && html`<td class="select-cell">${props.check?.(slot)}</td>`}
        <${UnitCell} unit="slot" n=${slot.n} />
        <td class="row-state">
          <${StateBadge} state=${status.state} startedAt=${status.startedAt} />
        </td>
        <td data-label="Runner">
          ${status.runnerName ? html`<code>${status.runnerName}</code>` : DASH}
        </td>
        <td data-label="Job"><${JobLink} job=${status.job} /></td>
        <td data-label="For" class="nowrap">${ranFor(status.job)}</td>
        <td data-label="Memory" class="nowrap wide-only">
          ${status.memoryBytes ? bytes(status.memoryBytes) : DASH}
        </td>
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
};
