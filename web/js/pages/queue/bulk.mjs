import { useState } from 'preact/hooks';

import { BulkActionBar } from '../../components/bulk-action-bar.mjs';
import { bulkQuantity } from '../../components/bulk-confirmation.mjs';
import { BulkConfirmation, confirmAction } from '../../components/dialog.mjs';
import { api } from '../../lib/api.mjs';
import { batchOptions, exportAction, runBatch } from '../../lib/bulk.mjs';
import { ACTIVE_STATES } from '../../lib/constants.mjs';
import { plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import {
  deniedReason,
  EVERY_PROJECT,
  may,
  QUEUE_RUNNERS,
} from '../../lib/rights.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { deleteJobs, deletionScope, previewJobs } from './history.mjs';
import { useMatching } from './selection.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @import {QueueQuery} from './query.mjs' */
/** @import {Selection} from './selection.mjs' */
/** @import {Removal} from '../../components/bulk-dialog.mjs' */
/** @import {BulkAction} from '../../components/bulk-action-bar.mjs' */

/**
 * @param {any[]} jobs - Selected active jobs
 * @returns {{
 * label: string;
 * icon: string;
 * path: string;
 * valid: boolean;
 * reason: string
 * }[]} The candidate commands and their availability for all selected jobs
 */
export function activeCommands(jobs) {
  const waiting = jobs.every(j => ['queued', 'parked'].includes(j.state));
  return [
    {
      label: 'Park',
      icon: 'pause',
      path: 'park',
      valid: jobs.every(j => j.state === 'queued'),
      reason: 'Only queued jobs can be parked.',
    },
    {
      label: 'Change priority',
      icon: 'flag',
      path: 'priority',
      valid: waiting,
      reason: 'Select only queued or parked jobs.',
    },
    {
      label: 'Cancel',
      icon: 'cancel',
      path: 'cancel',
      valid: jobs.every(j =>
        ['queued', 'parked', ...ACTIVE_STATES].includes(j.state)
      ),
      reason: 'Only active jobs can be cancelled.',
    },
  ];
}

/** @param {string} raw - Job
 * @param {string} path - Command
 * @param {ReturnType<typeof batchOptions>} options - Audit correlation
 * @param {number} [priority] - New or restored priority
 * @returns {Promise<unknown>} The response to the selected job command
 */
function post(raw, path, options, priority) {
  const id = encodeURIComponent(raw);
  switch (path) {
    case 'park':
      return api.post(`/jobs/${id}/park`, {}, options);
    case 'resume':
      return api.post(`/jobs/${id}/resume`, {}, options);
    case 'cancel':
      return api.post(`/jobs/${id}/cancel`, {}, options);
    case 'rerun':
      return api.post(`/jobs/${id}/rerun`, {}, options);
    case 'priority':
      return api.post(`/jobs/${id}/priority`, { priority }, options);
    default:
      throw new Error('Unknown job command.');
  }
}
/** @param {{ids:string[],picked:any[],selection:Selection,reload:()=>Promise<void>,priority:string}} context - Captured selection
 * @param {string} path - Command */
async function execute({ ids, picked, selection, reload, priority }, path) {
  if (path === 'cancel') {
    const ok = await confirmAction({
      title: `Cancel ${plural(ids.length, 'job')}?`,
      bulk: {
        description:
          'Running work will stop and waiting jobs will leave the queue.',
        items: picked.map(job => ({ title: job.title, detail: job.state })),
      },
      confirmLabel: `Cancel ${bulkQuantity(ids.length, 'job')}`,
      dismissLabel: 'Keep jobs',
      danger: true,
    });
    if (!ok) {
      return;
    }
  }
  const options = batchOptions(ids.length);
  const done = /** @type {string[]} */ ([]);
  try {
    await runBatch(ids, async id => {
      await post(id, path, options, Number(priority));
      done.push(id);
    });
  } finally {
    selection.clear();
    if (done.length) {
      /** Restore only completed edits. */
      const undo = async () => {
        const restore = batchOptions(done.length);
        try {
          for (const id of done) {
            if (path === 'park') {
              await post(id, 'resume', restore);
            } else {
              await post(
                id,
                'priority',
                restore,
                picked.find(j => j.id === id).priority
              );
            }
          }
        } finally {
          await reload();
        }
      };
      toast(
        `${plural(done.length, 'job')} updated.`,
        'ok',
        ['park', 'priority'].includes(path) ? undo : undefined
      );
    }
    await reload();
  }
}
/**
 * @param {{query:QueueQuery,project:string,ids:string[],picked?:any[],clear:()=>void,reload:()=>Promise<void>}} scope - Filtered history
 * @returns {Removal | undefined} Deletion controls and eligibility reasons for the history view
 */
export function removal({ query, project, ids, picked = [], clear, reload }) {
  const where = project ? { id: project } : undefined;
  if (
    query.view !== 'history' ||
    !may('manage', where) ||
    (query.project && !project)
  ) {
    return;
  }
  // The server deletes all the named jobs or none.
  const unmanaged = picked
    .map(job => deniedReason('manage', { id: job.projectId }))
    .find(Boolean);
  const everywhere =
    where || may('manage', EVERY_PROJECT)
      ? undefined
      : 'Filter by a project you manage to delete all matching jobs.';
  return {
    noun: 'job',
    description:
      'Finished jobs, logs and results will be removed while token usage stays in the totals.',
    selectedReason:
      ids.length > 1000
        ? 'Select up to 1,000 individual jobs or choose all matching.'
        : (unmanaged ?? undefined),
    // The server cannot filter a deletion by relation.
    allReason: query.relation
      ? 'Clear the Relation filter to delete all matching jobs.'
      : everywhere,
    /**
     * @param {boolean} all - Filter scope
     * @returns {ReturnType<typeof previewJobs>} The matching jobs and
     * confirmation details for the chosen scope
     */
    preview: all => previewJobs(deletionScope(ids, { ...query, project }, all)),
    /** @param {boolean} all - Filter scope
     * @param {string} [expected] - Reviewed set */
    run: async (all, expected) => {
      await deleteJobs(
        deletionScope(ids, { ...query, project }, all),
        expected
      );
      clear();
      await reload();
    },
  };
}
/**
 * @param {{items:any[],saving:boolean,save:(busy:boolean)=>void,edit:(open:boolean)=>void,run:(path:string)=>Promise<void>,set:(value:string)=>void,priority:string,disabled:boolean}} props - Priority editor
 * @returns {Markup} The priority editor modal and its save controls
 */
function Priority({ items, saving, save, edit, run, set, priority, disabled }) {
  return html`<${BulkConfirmation}
    title="Change priority?"
    description="The new priority changes where these jobs wait in the queue."
    items=${items.map(job => ({ title: job.title, detail: `Priority ${job.priority}` }))}
    confirmLabel="Apply priority"
    disabled=${disabled}
    busy=${saving}
    close=${() => edit(false)}
    submit=${async () => {
      save(true);
      try {
        await run('priority');
      } catch (error) {
        toastError(error);
      } finally {
        save(false);
        edit(false);
      }
    }}
  >
    <label
      >Priority<input
        type="number"
        required
        min="-1000"
        max="1000"
        value=${priority}
        onInput=${(/** @type {any} */ e) => set(e.target.value)}
    /></label>
  <//>`;
}
/**
 * @param {{query:QueueQuery,list:any[],total:number,selection:Selection,reload:()=>Promise<void>}} props - Current queue view
 * @returns {Markup} The actions available for the selected jobs
 */
export function JobBulk({ query, list, total, selection, reload }) {
  const active = query.view === 'active';
  const { busy, selectAll } = useMatching(query, selection);
  const picked = list.filter(job => selection.ids.has(job.id));
  const ids = active ? picked.map(j => j.id) : [...selection.ids];
  const [editing, edit] = useState(false);
  const [priority, set] = useState('0');
  const [saving, save] = useState(false);
  const project = query.project ? list[0]?.projectId : '';
  const needs = active ? QUEUE_RUNNERS : 'queue';
  const denied =
    deniedReason(needs) ||
    picked.map(job => deniedReason(needs, { id: job.projectId })).find(Boolean);
  /** Clears all pages.
   * @returns {void} No value
   */
  const clear = selection.clear;
  /**
   * @param {string} path - Validated command
   * @returns {Promise<void>} A promise that settles when the chosen bulk
   * command finishes
   */
  const run = path =>
    execute({ ids, picked, selection, reload, priority }, path);
  /** @type {BulkAction[]} */
  const actions = active
    ? activeCommands(picked).map(c => ({
        ...c,
        reason: denied || (!c.valid ? c.reason : null),
        /** Run menu command.
         * @returns {void | Promise<void>} A completion promise for a command,
         * or void when opening the editor
         */
        run: () => (c.path === 'priority' ? edit(true) : run(c.path)),
      }))
    : [
        {
          label: 'Re-run',
          icon: 'rerun',
          reason: denied,
          /** Run menu command.
           * @returns {Promise<void>} A promise that settles when the selected
           * reruns finish
           */
          run: () => run('rerun'),
        },
      ];
  actions.push(exportAction('jobs', ids, clear));
  return (
    (list.length > 0 || selection.active) &&
    html`<${BulkActionBar}
        enter=${selection.active ? undefined : selection.enter}
        count=${ids.length}
        total=${active ? list.length : total}
        clear=${clear}
        busy=${busy || saving}
        selectAll=${
          active
            ? () =>
                selection.pickAll(
                  list.map(j => j.id),
                  true
                )
            : selectAll
        }
        actions=${actions}
        remove=${removal({ query, project, ids, picked, clear, reload })}
      />
      ${editing && html`<${Priority} ...${{ items: picked, saving, edit, save, run, set, priority, disabled: !ids.length || Boolean(denied) }} />`}`
  );
}
