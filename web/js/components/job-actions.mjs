import { createRef } from 'preact';
import { useEffect, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { ACTIVE_STATES } from '../lib/constants.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { deniedReason, isAdmin } from '../lib/rights.mjs';
import { toast } from '../lib/toast.mjs';
import { RepeatAccount } from './account-status.mjs';
import { confirmAction, Modal } from './dialog.mjs';
import { Icon } from './icons.mjs';
import { PriorityDialog } from './job-priority.mjs';
import { RowAction, RowActions } from './row-actions.mjs';
import { SplitButton } from './split-button.mjs';
import { TruncatedText } from './truncated-text.mjs';
import { ErrorNotice, StateBadge } from './ui.mjs';

/** @import { Markup } from '../types.d.ts' */

const MOVES = /** @type {const} */ ([
  ['top', 'Move to top'],
  ['up', 'Move up'],
  ['down', 'Move down'],
  ['bottom', 'Move to bottom'],
]);

/**
 * A move past a job of another priority takes its priority, so the order
 * changes the way it was asked (`move` in src/services/queue/order.mjs).
 */
const MOVE_NOTE = 'Passing a job of another priority takes its priority.';

/** States in which a job's priority can still change. */
const WAITING = new Set(['queued', 'parked']);

/** @type {Record<string, string>} */
const CANCEL_LABELS = { running: 'Cancel job', queued: 'Remove from queue' };

/** States in which a job can be cancelled. */
const CANCELLABLE = new Set([...WAITING, ...ACTIVE_STATES]);

/**
 * States of a finished job, which can be rerun as a new job or deleted from
 * the history.
 */
const FINISHED = new Set(['succeeded', 'failed', 'cancelled']);

/**
 * Cancels a job after a confirmation that says whether a running agent is
 * stopped.
 *
 * @param {any} job - The job
 * @returns {Promise<boolean>} False when the user backed out
 */
const cancelJob = async job => {
  const cascade = job.children?.some(
    (/** @type {any} */ child) => child.state === 'queued'
  );
  const effect = `${
    cascade ? 'Also cancel queued sub-jobs. ' : ''
  }Vespiary stops any running work and keeps the job’s branch if it exists.`;
  const ok = await confirmAction({
    title: `Cancel “${job.title}”?`,
    body:
      job.state === 'queued'
        ? `This removes the job from the queue. ${effect}`
        : effect,
    dismissLabel: 'Keep running',
    confirmLabel: 'Cancel job',
    danger: true,
  });
  if (ok) {
    await api.post(
      `/jobs/${encodeURIComponent(job.id)}/cancel`,
      cascade ? { cascade: true } : {}
    );
  }

  return ok;
};

/**
 * Deletes a finished job from the history after a confirmation.
 *
 * @param {any} job - The job
 * @returns {Promise<boolean>} False when the user backed out
 */
const deleteJob = async job => {
  const ok = await confirmAction({
    title: `Delete “${job.title}”?`,
    body: 'This deletes the job, its logs and its result. Its token usage still counts in the usage totals.',
    confirmLabel: 'Delete job',
    danger: true,
  });
  if (ok) {
    await api.del(`/jobs/${encodeURIComponent(job.id)}`);
  }

  return ok;
};

/**
 * @typedef {object} JobActionsProps
 * @property {boolean} [labelled] - Show button text and keep actions visible on phones
 * @property {any} job - The job
 * @property {() => void} reload - What to do after a change
 * @property {(job: any) => void} [onRerun] - What to do with the new job of a
 * rerun, instead of a reload
 * @property {() => void} [onDeleted] - What to do once the job is deleted,
 * instead of a reload
 * @property {string} [project] - The name of the job's project, which the
 * signed-in person's permissions may leave out
 */

/**
 * Older local jobs have a commit but no explicit skip reason.
 *
 * @param {any} job - Job in the queue or on its own page
 * @returns {boolean} Whether to offer a one-time push
 */
const canPush = job =>
  isAdmin() &&
  job.state === 'succeeded' &&
  job.mode === 'rw' &&
  job.branch &&
  job.metadata?.pushed === false &&
  job.metadata.commit &&
  job.metadata.commits > 0 &&
  !('sourceWrite' in job.metadata) &&
  !job.metadata.sourceWriteError;

/**
 * Pushes the saved commit and refreshes the job after either outcome.
 *
 * @param {JobActionsProps & {label?:string}} props - The job and refresh callback
 * @returns {Markup} The push action when available
 */
export const PushBranch = ({
  job,
  reload,
  labelled,
  label = job.pushError ? 'Push again' : 'Push branch',
}) => {
  if (!canPush(job)) {
    return null;
  }
  /** Publishes one branch without changing the project's setting. */
  const push = async () => {
    try {
      await api.post(`/jobs/${encodeURIComponent(job.id)}/push`, {});
      toast('Branch pushed.', 'ok');
    } finally {
      reload();
    }
  };
  return html`<${RowAction}
    labelled=${labelled}
    label=${label}
    title=${label}
    icon="send"
    onClick=${push}
  />`;
};

/**
 * Refreshes the list after a successful queue change.
 *
 * @param {() => Promise<unknown>} send - The request
 * @param {string} done - The toast text
 * @param {() => void} reload - Refresh after the action
 * @returns {() => Promise<void>} The click handler
 */
const act = (send, done, reload) => async () => {
  await send();
  toast(done, 'ok');
  reload();
};

/**
 * Controls that disappear as soon as the job leaves the queue.
 * @param {JobActionsProps & {denied: string | null}} props - Job and editor trigger
 * @returns {Markup} Move and park buttons
 */
const QueuedActions = ({ job, reload, labelled, denied }) => {
  const id = encodeURIComponent(job.id);
  return html`<div
      class="job-moves control-row"
      data-size="small"
      role="group"
      aria-label="Reorder"
    >
      ${labelled ? html`<span aria-hidden="true">Move</span>` : null}
      ${MOVES.map(
        ([to, label]) =>
          html`<${RowAction}
            icon=${to}
            label=${`${label}: ${job.title}`}
            title=${`${label}. ${MOVE_NOTE}`}
            denied=${denied}
            onClick=${act(() => api.post(`/jobs/${id}/move`, { to }), `Moved ${to}.`, reload)}
          />`
      )}
    </div>
    <${RowAction}
      labelled=${labelled}
      denied=${denied}
      label=${`Park ${job.title}`}
      onClick=${act(() => api.post(`/jobs/${id}/park`, {}), 'Job parked.', reload)}
      icon="pause"
      title="Park"
    />`;
};

/** Renders the default rerun action with the option to pin its base commit.
 * @param {string} label - Accessible name of the rerun action
 * @param {JobActionsProps['labelled']} labelled - Whether to show the action text
 * @param {(sameCommit: boolean) => Promise<void>} run - Reruns the job
 */
const rerunSplitButton = (label, labelled, run) =>
  html`<${SplitButton}
    small
    iconOnly=${!labelled}
    label=${label}
    menuLabel="Base options"
    title="Run again"
    onClick=${() => run(false)}
    menu=${html`<${RowAction}
      labelled
      label="Run again on the same commit"
      title="Run again on the same commit"
      icon="rerun"
      onClick=${() => run(true)}
    />`}
    ><${Icon} name="rerun" />${labelled ? 'Run again' : null}<//
  >`;

/**
 * Words for the toast after a rerun.
 * @param {string} mode - How the job was queued again
 * @param {{state:string,metadata?:Record<string, any>}} next - The new job
 * @returns {string} The message
 */
const rerunMessage = (mode, next) => {
  if (next.state === 'parked') {
    return 'Waiting for approval.';
  }
  const messages = new Map([
    ['new', 'New job queued.'],
    ['resumed', 'Job resumed in place.'],
  ]);
  const omitted = next.metadata?.rerunIssuesOmitted;
  const note = omitted ? ` Unavailable issue links omitted: ${omitted}.` : '';
  return `${messages.get(mode) ?? 'Job queued again.'}${note}`;
};

/** Render the same control in tables, notices and job details.
 * @param {JobActionsProps} props - Job and refresh callbacks
 */
export const runAgainAction = ({ job, project, reload, onRerun, labelled }) => {
  const hold = job.metadata?.runnerHold;
  const held = hold && !hold.released;
  let denied = deniedReason('queue', { id: job.projectId, name: project });
  if (!denied && held && !isAdmin()) {
    denied = 'Waiting for runner approval.';
  }
  if (!denied && job.state !== 'parked' && !FINISHED.has(job.state)) {
    denied = `Job is already ${job.state}.`;
  }
  /** @param {boolean} sameCommit - Pin the original base */
  const run = async sameCommit => {
    /** @type {{accountId?:string|null,accountFailover?:boolean}} */
    const choice = {};
    const ask = isAdmin() && job.provider;
    if (held || ask) {
      const ok = await confirmAction({
        title: 'Run again?',
        body: html`${held ? 'This releases the job without waiting for runner approval.' : ''}${ask && html`<${RepeatAccount} job=${job} choice=${choice} />`}`,
        confirmLabel: 'Run again',
      });
      if (!ok) {
        return;
      }
    }
    const { mode, job: next } = await api.post(
      `/jobs/${encodeURIComponent(job.id)}/run-again`,
      { ...choice, ...(sameCommit && { sameCommit }) }
    );
    toast(rerunMessage(mode, next), 'ok');
    if (mode === 'new' && onRerun) {
      onRerun(next);
    } else {
      reload();
    }
  };
  const menu =
    onRerun &&
    !denied &&
    job.state === 'succeeded' &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(job.metadata?.baseCommit) &&
    job.metadata.baseCommit !== job.baseRef;
  const label = `Run again: ${job.title}`;
  if (menu) {
    return rerunSplitButton(label, labelled, run);
  }
  return html`<${RowAction}
    labelled=${labelled}
    denied=${denied}
    label=${label}
    title="Run again"
    icon="rerun"
    onClick=${() => run(false)}
  />`;
};

/** Look up the current state and permissions for a linked job.
 * @param {{id:string}} props - Related job
 */
export const RelatedRunAgain = ({ id }) => {
  const { data, reload } = useResource(
    signal => api.get(`/jobs/${encodeURIComponent(id)}`, { signal }),
    [id],
    { events: ['job.*'] }
  );
  return data?.id === id ? runAgainAction({ job: data, reload }) : null;
};

/**
 * Queue controls for one job; which ones show depends on its state. Those
 * the signed-in person may not take say why; deleting, an owner's, shows to
 * owners only.
 *
 * @param {JobActionsProps} props - The job, what to do after a change, and
 * its project's name
 * @returns {Markup} The button row
 */
export const JobActions = ({
  job,
  reload,
  onRerun,
  onDeleted,
  project,
  labelled,
}) => {
  const id = encodeURIComponent(job.id);
  const denied = deniedReason('queue', { id: job.projectId, name: project });
  /** Cancels the job, unless the user backs out. */
  const cancel = async () => {
    const cancelled = await cancelJob(job);
    if (cancelled) {
      toast('Job cancelled.', 'ok');
      reload();
    }
  };
  /** Deletes the job, unless the user backs out. */
  const remove = async () => {
    const deleted = await deleteJob(job);
    if (deleted) {
      toast('Job deleted.', 'ok');
      (onDeleted ?? reload)();
    }
  };
  /** @type {import('preact').RefObject<(() => void) | null>} */
  const priority = createRef();
  const queued = job.state === 'queued';
  const finished = FINISHED.has(job.state);

  const overflow =
    !labelled && !ACTIVE_STATES.includes(job.state)
      ? `Actions for ${job.title}`
      : undefined;
  const cancelText = CANCEL_LABELS[job.state] ?? 'Cancel';
  const [cancelLabel, cancelTitle] = labelled
    ? [cancelText, cancelText]
    : [`Cancel job ${job.title}`, 'Cancel job'];
  const action = { labelled, denied };

  return html`<${RowActions} overflow=${overflow} key=${id}>
      ${runAgainAction({ job, project, reload, onRerun, labelled })}
      <${PushBranch} job=${job} reload=${reload} labelled=${labelled} />
      ${WAITING.has(job.state) ? html`<${RowAction} ...${action} labelled=${false} opensDialog icon="flag" title="Priority" label=${`Priority of ${job.title}`} onClick=${() => priority.current?.()} />` : null}
      ${queued ? html`<${QueuedActions} ...${action} job=${job} reload=${reload} />` : null}
      ${finished && isAdmin() ? html`<${RowAction} labelled=${labelled} danger opensDialog label=${`Delete ${job.title}`} onClick=${remove} icon="trash" title="Delete" />` : null}
      ${CANCELLABLE.has(job.state) ? html`<${RowAction} ...${action} danger opensDialog label=${cancelLabel} onClick=${cancel} icon="cancel" title=${cancelTitle} />` : null}
    <//>
    ${WAITING.has(job.state) ? html`<${PriorityDialog} key=${`priority-${job.id}`} job=${job} reload=${reload} showRef=${priority} />` : null}`;
};
/** Search only while the command palette is open. */
const JobCommands = () => {
  const [query, setQuery] = useState('');
  const { data, error, reload } = useResource(
    signal =>
      api.get(
        `/jobs?view=summary&limit=8&q=${encodeURIComponent(query.trim())}`,
        {
          signal,
        }
      ),
    [query],
    { events: ['job.*', 'queue.*'] }
  );
  return html`<input
      type="search"
      aria-label="Find a job"
      placeholder="Find a job"
      maxlength="200"
      value=${query}
      onInput=${(/** @type {any} */ event) => setQuery(event.currentTarget.value)}
    />
    <${ErrorNotice} error=${error} retry=${reload} />
    ${data?.jobs.length === 0 ? html`<p>No matching jobs.</p>` : null}
    ${data?.jobs.map(
      (/** @type {any} */ job) =>
        html`<div
          class="row-actions control-row"
          data-size="small"
          key=${job.id}
        >
          <${TruncatedText} text=${job.title} />
          <${StateBadge} state=${job.state} />
          ${runAgainAction({ job, reload, labelled: true })}
        </div>`
    )}`;
};

/** Keep the shortcut out of existing modal dialogs. */
export const JobPalette = () => {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    /** @param {KeyboardEvent} event - Global shortcut */
    const shortcut = event => {
      if (
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === 'k' &&
        !event.defaultPrevented &&
        !document.querySelector('dialog[open]')
      ) {
        event.preventDefault();
        setOpen(true);
      }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);
  return open
    ? html`<${Modal} open title="Run again" onClose=${() => setOpen(false)}
        ><${JobCommands}
      /><//>`
    : null;
};

/** @param {{title:string,row:import('./notifications.mjs').Entry,project?:import('./project-link.mjs').Project,change:import('./notifications.mjs').Change}} props - Job notice */
export const JobNoticeAction = ({ row, project, change, title }) => {
  if (row.kind !== 'job') {
    return null;
  }
  const id = row.path.split('/').at(-1);
  if (row.state === 'parked') {
    return html`<${RelatedRunAgain} id=${id} />`;
  }
  /** Mark the original notice read after the action succeeds. */
  const reload = () => change('read', row.key);
  return runAgainAction({
    job: {
      id,
      title,
      state: row.state,
      projectId: row.projectId,
    },
    project: project?.name,
    reload,
  });
};
