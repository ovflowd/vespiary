import { useState } from 'preact/hooks';

import { JobActions } from '../../components/job-actions.mjs';
import { Badge, StateBadge, Time } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { attemptLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { deniedReason } from '../../lib/rights.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { PushBadge } from './push-badge.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** States in which a job's priority can still change. */
const WAITING = new Set(['queued', 'parked']);

/**
 * Leaves an input on Enter, which commits it.
 *
 * @param {KeyboardEvent} event - A key press in the input
 * @returns {void}
 */
const blurOnEnter = event => {
  if (event.key === 'Enter') {
    /** @type {HTMLInputElement} */ (event.currentTarget).blur();
  }
};

/**
 * Inline priority editor: commits on Enter or blur.
 *
 * @param {{ job: any, onSaved: () => void }} props - The job, and what to do
 * after a change
 * @returns {Markup} The number input
 */
const PriorityInput = ({ job, onSaved }) => {
  const [value, setValue] = useState(String(job.priority));
  /** Saves a changed, valid priority; puts back the old one otherwise. */
  const commit = async () => {
    const priority = Number(value);
    if (!Number.isInteger(priority) || priority === job.priority) {
      setValue(String(job.priority));

      return;
    }

    try {
      await api.post(`/jobs/${encodeURIComponent(job.id)}/priority`, {
        priority,
      });
      toast(`Priority of “${job.title}” set to ${priority}.`, 'ok');
      onSaved();
    } catch (error) {
      setValue(String(job.priority));
      toastError(error);
    }
  };

  return html`<input
    type="number"
    class="small priority-input"
    min="-1000"
    max="1000"
    value=${value}
    aria-label=${`Priority of ${job.title}`}
    onInput=${(/** @type {any} */ event) => setValue(event.currentTarget.value)}
    onBlur=${commit}
    onKeyDown=${blurOnEnter}
  />`;
};

/**
 * Title, review badge and attempt of a job.
 *
 * @param {{ job: any }} props - The job
 * @returns {Markup} The cell content
 */
const JobTitle = ({ job }) => {
  const attempt = attemptLabel(job);

  return html`<a href=${href(jobPath(job.id))}>${job.title}</a>
    ${job.kind === 'review' ? html` <${Badge} tone="info" plain=${true}>review<//>` : null}
    ${attempt ? html`<div class="muted small">${attempt}</div>` : null}`;
};

/**
 * @typedef {object} JobRowProps
 * @property {any} job - The job
 * @property {boolean} active - Whether the active view is shown (else the
 * history)
 * @property {string} project - Name of the job's project
 * @property {() => void} reload - Reloads the jobs
 * @property {boolean} [selected] - Whether the job is picked (history only)
 * @property {(id: string, on: boolean) => void} [onSelect] - Picks or drops
 * the job; the row has a checkbox only with it
 */

/**
 * One job in the queue table.
 *
 * @param {JobRowProps} props - The job, the view, its project's name, a
 * reload, and its selection
 * @returns {Markup} The table row
 */
export const JobRow = ({ job, active, project, reload, selected, onSelect }) =>
  html`<tr>
    ${
      onSelect
        ? html`<td class="select-cell">
            <input
              type="checkbox"
              checked=${selected}
              aria-label=${`Select ${job.title}`}
              onChange=${(/** @type {any} */ event) => onSelect(job.id, event.currentTarget.checked)}
            />
          </td>`
        : null
    }
    ${active ? html`<td class="num">${job.position ?? ''}</td>` : null}
    <td><${JobTitle} job=${job} /></td>
    <td>${project}</td>
    <td>
      <${StateBadge} state=${job.state} />
      <${PushBadge} reason=${job.pushError} />
    </td>
    <td>
      ${
        WAITING.has(job.state) &&
        !deniedReason('queue', { id: job.projectId, name: project })
          ? html`<${PriorityInput} job=${job} onSaved=${reload} />`
          : job.priority
      }
    </td>
    <td class="small">
      ${job.provider}${job.model ? html`<div class="muted">${job.model}</div>` : null}
    </td>
    <td class="small nowrap">
      <${Time} at=${active ? job.createdAt : job.finishedAt} />
    </td>
    <td class="actions-cell">
      <${JobActions} job=${job} reload=${reload} project=${project} />
    </td>
  </tr>`;
