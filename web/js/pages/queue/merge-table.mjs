import { useRef, useState } from 'preact/hooks';

import { BulkActionBar } from '../../components/bulk-action-bar.mjs';
import { CopyButton } from '../../components/buttons.mjs';
import { Icon } from '../../components/icons.mjs';
import { IntegrationIcon } from '../../components/integration-icon.mjs';
import {
  ActionsCell,
  RowAction,
  RowActions,
} from '../../components/row-actions.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import { JobTitle } from '../../components/truncated-text.mjs';
import { ACTIONS_COLUMN, Badge, DataTable } from '../../components/ui.mjs';
import { duration } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { approval } from '../../lib/merge-queue.mjs';
import { href, jobPath, location } from '../../lib/router.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { sourceIcon } from '../projects/sources.mjs';
import { useSelection } from './selection.mjs';

/** @typedef {{lane:any,entries:any[],project:any,history?:boolean,run:(action:string,items:any[],extra?:object)=>Promise<void>}} TableProps */
/** @param {{state:string}} entry - Landing outcome */
export function needsReconciliation(entry) {
  return ['unknown: verify', 'needs verification'].includes(entry.state);
}

/** @param {string} url - Destination
 * @param {string} icon - Action icon
 * @param {string} label - Accessible name */
export function iconLink(url, icon, label) {
  return html`<${Tooltip} content=${label}
    ><a class="button small ghost" aria-label=${label} href=${url}
      ><${Icon} name=${icon} /></a
  ><//>`;
}

/** @param {any} e - Queue entry */
const removable = e =>
  !needsReconciliation(e) &&
  !['landing', 'landed', 'landed-equivalent'].includes(e.state);

/** @param {TableProps} props - One lane's active or landed work */
export function MergeTable(props) {
  const { entries, history, lane, run } = props;
  const selection = useSelection([lane.key]);
  const drag = useRef('');
  const selected = entries.filter(e => removable(e) && selection.ids.has(e.id));
  const waiting = entries.filter(e => e.state === 'waiting');
  const move = mover(waiting, run);
  const eligible = entries.filter(removable);
  const extra = 'merge-extra';
  return html`${bulkActions(selected, { run, lane }, eligible, selection)}
    <${DataTable}
      caption=${`${(history ? 'Landed on ' : 'Merge queue for ') + lane.name} → ${lane.base}`}
      columns=${[
        !history
          ? {
              label: html`<input
                type="checkbox"
                aria-label="Select all editable entries"
                disabled=${!eligible.length}
                checked=${eligible.length > 0 && selected.length === eligible.length}
                indeterminate=${selected.length > 0 && selected.length < eligible.length}
                onChange=${(/** @type {any} */ event) =>
                  selection.pickAll(
                    eligible.map(e => e.id),
                    event.currentTarget.checked
                  )}
              />`,
              class: 'select-cell',
            }
          : null,
        { label: history ? 'Commit' : '#', class: extra },
        'Work',
        'Status',
        ...['Reviewed', 'Verdict / Approval', 'Priority', 'Age'].map(label => ({
          label,
          class: extra,
        })),
        ACTIONS_COLUMN,
      ]}
    >
      ${entries.map(e => html`<${MergeRow} key=${e.id} ...${{ ...props, e, selection, drag, move, index: waiting.indexOf(e), count: waiting.length }} />`)}
    <//>`;
}

/** @typedef {TableProps & {e:any,index:number,count:number,drag:{current:string},move:(id:string,index:number)=>void,selection:ReturnType<typeof useSelection>}} RowProps */
/** @param {RowProps} props - Work and ordering controls */
function MergeRow(props) {
  const { e, history, selection } = props;
  const [expanded, toggle] = useState(false);
  const title = e.title || e.id;

  const active = ['rebasing', 'checking', 'landing'].includes(e.state);
  const { position, reviewed, verdict, priority, age } = rowFields(props);
  return html`<tr
      class=${active ? 'merge-active' : ''}
      ref=${focusEntry(e)}
      ...${moveHandlers(props)}
    >
      ${!history && html`<td class="select-cell">${removable(e) && html`<input type="checkbox" aria-label=${`Select ${title}`} checked=${selection.ids.has(e.id)} onChange=${(/** @type {any} */ event) => selection.pick(e.id, event.currentTarget.checked)} />`}</td>`}
      <td class="merge-extra">${position}</td>
      ${workCell(props)} ${statusCell(props, active)}
      ${[reviewed, verdict, priority, age].map(value => html`<td class="merge-extra small">${value}</td>`)}
      <${ActionsCell}>
        <button
          class="merge-details small icon ghost"
          type="button"
          aria-expanded=${expanded}
          aria-label="Entry details"
          onClick=${() => toggle(!expanded)}
        >
          <${Icon} name=${expanded ? 'up' : 'down'} />
        </button>
        ${rowActions(props)}<//
      >
    </tr>
    ${
      expanded &&
      html`<tr class="merge-details">
        <td colspan=${history ? 3 : 4}>
          <div class="row small">
            ${position}
            ${e.parentId && html`<a href=${href(jobPath(e.parentId))}>Parent job</a>`}
            <span>Reviewed ${reviewed}</span> ${verdict}
            <span>Priority ${priority}</span> Age ${age}
          </div>
        </td>
      </tr>`
    }`;
}

/** @param {any} e - Entry targeted by a job badge */
function focusEntry(e) {
  return (/** @type {HTMLElement|null} */ node) => {
    const query = location.value.query;
    if (
      node &&
      query.get('entry') === e.id &&
      query.get('base') === e.target &&
      !node.dataset.focused
    ) {
      node.dataset.focused = 'true';
      requestAnimationFrame(() => node.scrollIntoView({ block: 'center' }));
    }
  };
}

/** @param {any[]} waiting - Reorderable entries
 * @param {TableProps['run']} run - Apply adjacent moves */
function mover(waiting, run) {
  /** @param {string} id - Waiting job
   * @param {number} target - Index among waiting jobs */
  return async function move(id, target) {
    const from = waiting.findIndex(e => e.id === id);
    if (from < 0 || target < 0 || target >= waiting.length || from === target) {
      return;
    }
    try {
      await run(
        from < target ? 'down' : 'up',
        Array.from({ length: Math.abs(target - from) }, () => ({ id }))
      );
    } catch (error) {
      toastError(error);
    }
  };
}

/** @param {any[]} selected - Editable entries
 * @param {Pick<TableProps,'run'|'lane'>} props - Lane commands
 * @param {any[]} eligible - Removable entries
 * @param {ReturnType<typeof useSelection>} selection - Lane selection
 */
function bulkActions(selected, { run, lane }, eligible, selection) {
  const raise = selected.filter(
    e => e.state === 'waiting' && e.priority < 1000
  );
  /** Clears this lane. */
  const clear = () => selection.pickAll([...selection.ids], false);
  /** Raises only waiting entries below the maximum. */
  async function increase() {
    await run('raiseSelected', raise);
    clear();
    toast('Priority raised.', 'ok', async () => {
      await run('restorePriority', raise);
    });
  }
  return html`<${BulkActionBar}
    count=${selected.length}
    total=${eligible.length}
    clear=${clear}
    selectAll=${() =>
      selection.pickAll(
        eligible.map(e => e.id),
        true
      )}
    actions=${[{ icon: 'top', label: 'Raise priority', count: raise.length, reason: raise.length ? null : 'Select waiting entries below maximum priority.', run: increase }]}
    remove=${{
      description: `Remove entries from the merge queue for ${lane.name} → ${lane.base}. Jobs and branches are kept.`,
      /** @param {boolean} all - Entire lane */
      run: async all => {
        await run('removeConfirmed', all ? eligible : selected);
        clear();
      },
    }}
  />`;
}

/** @param {RowProps} props - Waiting work and drop target */
function moveHandlers({ drag, index, move, e }) {
  const waiting = index >= 0;
  return {
    /** @param {DragEvent} event - Allow drops within this queue */
    onDragOver: event => {
      if (waiting && drag.current) {
        event.preventDefault();
      }
    },
    /** @param {DragEvent} event - Drop on a waiting position */
    onDrop: event => {
      if (waiting && drag.current) {
        event.preventDefault();
        move(drag.current, index);
        drag.current = '';
      }
    },
    /** @param {KeyboardEvent} event - Move with Alt and an arrow */
    onKeyDown: event => {
      if (
        waiting &&
        event.altKey &&
        ['ArrowUp', 'ArrowDown'].includes(event.key)
      ) {
        event.preventDefault();
        move(e.id, index + (event.key === 'ArrowUp' ? -1 : 1));
      }
    },
  };
}
/** @param {RowProps} props - Work and relation */
function workCell({ e, index, drag, project }) {
  const waiting = index >= 0;
  return html`
    <td class="merge-work">
      <div>
        ${
          waiting &&
          html`<${Tooltip}
            content="Drag to reorder or use Alt + ↑ / ↓ in this row"
            toggleOnClick=${false}
            ><span
              tabindex="0"
              role="img"
              aria-label="Reorder"
              class="merge-grip"
              draggable="true"
              onDragStart=${(/** @type {DragEvent} */ event) => {
                drag.current = e.id;
                event.dataTransfer?.setData('text/plain', e.id);
              }}
              onDragEnd=${() => {
                drag.current = '';
              }}
              ><${Icon} name="menu" /></span
          ><//>`
        }
        <${IntegrationIcon}
          kind=${project ? sourceIcon(project) : 'git'}
          size="small"
        />
        <${JobTitle} job=${e} href=${href(jobPath(e.id))} />
        ${
          e.parentId &&
          html`<${Tooltip} content=${`Parent job ${e.parentId}`}
            ><a class="merge-extra" href=${href(jobPath(e.parentId))}
              ><${Badge} plain>Child<//></a
            ><//
          >`
        }
      </div>
    </td>
  `;
}
/** @param {any} e - Status context
 * @param {boolean} blocked - Pending decision or dependency */
function statusInfo(e, blocked) {
  return [
    e.reason,
    blocked && e.state !== 'waiting' && e.state,
    e.depends.length && `After ${e.depends.join(', ')}`,
    e.candidate && `Candidate ${e.candidate}`,
    e.observedBase && `Verified tip ${e.observedBase}`,
    e.baseline && `Baseline ${e.baseline.join(', ') || 'No checks configured'}`,
  ]
    .filter(Boolean)
    .join(' · ');
}
/** @param {RowProps} props - Job and dependencies
 * @param {boolean} active - Integration in progress */
function statusCell({ e, lane, index }, active) {
  const waiting = index >= 0;
  const blocked =
    needsReconciliation(e) ||
    e.state === 'needs decision' ||
    (waiting &&
      e.depends.some(
        (/** @type {string} */ id) =>
          !lane.entries.some(
            (/** @type {any} */ item) =>
              item.id === id &&
              ['landed', 'landed-equivalent'].includes(item.state)
          )
      ));
  const status = blocked ? 'blocked' : e.state;

  const info = statusInfo(e, blocked);
  const seconds = Math.max(0, Math.ceil((e.retryAt - Date.now()) / 1000));
  const retry = e.retryAt ? ` · Next retry in ${seconds}s` : '';
  const tones = /** @type {Record<string,string>} */ ({
    failed: 'danger',
    blocked: 'warn',
    landed: 'ok',
    'landed-equivalent': 'ok',
    approved: 'ok',
  });
  return html`
    <td>
      <${Badge}
        detail=${info}
        tone=${active ? 'info' : (tones[status] ?? 'neutral')}
        >${status}<//
      >
      ${e.attempt && html`<small>Attempt ${e.attempt} of ${e.limit}${retry} · ${e.reason}</small>`}
    </td>
  `;
}
/** @param {RowProps} props - Entry command */
function entryButton({ e, run }) {
  /** @param {string} action - Queue command
   * @param {string} icon - Icon name
   * @param {string} label - Accessible label
   * @param {object} [extra] - Command arguments */
  const button = (action, icon, label, extra) =>
    html`<${RowAction}
      label=${label}
      title=${label}
      icon=${icon}
      danger=${action === 'remove'}
      onClick=${() => run(action, [e], extra)}
    />`;

  return button;
}
/** @param {RowProps} props - Shared desktop and phone values */
function rowFields(props) {
  const { e, lane, index, history } = props;
  const waiting = index >= 0;
  const button = entryButton(props);
  const rank = e.position ? `#${e.position}` : '—';
  const fallback = e.verdict ? 'warn' : 'neutral';
  const position = history
    ? html`<code
        >${e.commitRoot ? html`<a href=${e.commitRoot + e.candidate}>${e.candidate.slice(0, 7)}</a>` : e.candidate.slice(0, 7)}</code
      >`
    : rank;
  const reviewed = html`<${Tooltip}
      content=${e.head + (e.base ? ` · rebased onto ${e.base.slice(0, 7)} (${e.base})` : '')}
      ><code tabindex="0">${e.head.slice(0, 7)}</code><//
    ><${CopyButton} compact text=${e.head} label="Copy reviewed SHA" />`;
  const verdict = html`<a href=${href(jobPath(e.review))}
      ><${Badge} plain tone=${e.verdict === 'APPROVED' ? 'ok' : fallback}
        >${e.verdict || 'Review'}<//
      ></a
    >
    <span class="small">${approval(e, lane)}</span>`;
  const priority = html`${waiting && e.priority > -1000 && button('priority', 'minus', 'Lower priority', { priority: e.priority - 1 })}${e.priority}${waiting && e.priority < 1000 && button('priority', 'plus', 'Increase priority')}`;
  const age = duration(Date.now() - e.reviewedAt);

  return { position, reviewed, verdict, priority, age };
}
/** @param {RowProps} props - Actions for this state */
function rowActions(props) {
  const { e, index, count } = props;
  const waiting = index >= 0;
  const title = e.title || e.id;
  const button = entryButton(props);
  return html` <${RowActions} overflow=${`Actions for ${title}`}>
    ${index > 0 && button('up', 'up', 'Move up')}
    ${waiting && index < count - 1 && button('down', 'down', 'Move down')}
    ${waiting && e.priority < 1000 && button('priority', 'top', 'Raise priority')}
    ${iconLink(href(jobPath(e.review)), 'search', 'View review')}
    ${e.integration && iconLink(href(jobPath(e.integration)), 'logs', 'Integration log')}
    ${e.checks?.map((/** @type {string} */ id, /** @type {number} */ i) => iconLink(href(jobPath(id)), 'terminal', i ? 'Candidate log' : 'Baseline log'))}
    ${e.state === 'failed' && html`${button('retry', 'rerun', 'Retry')}${e.fix ? iconLink(href(jobPath(e.fix)), 'wrench', 'Fix job') : button('fix', 'wrench', 'Queue fix')}`}
    ${needsReconciliation(e) && button('reconcile', 'refresh', 'Check remote history', { candidate: e.candidate })}
    ${e.state === 'needs decision' && button('approve', 'check', 'Approve Land', { candidate: e.candidate, expected: e.base })}
    ${removable(e) && button('remove', 'trash', 'Remove')}
  <//>`;
}
