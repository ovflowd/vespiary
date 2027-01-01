import { createRef } from 'preact';
import { useContext } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { ACTIVE_STATES } from '../lib/constants.mjs';
import { html } from '../lib/html.mjs';
import { InMenu } from '../lib/menu.mjs';
import { deniedReason, isAdmin, may, QUEUE_RUNNERS } from '../lib/rights.mjs';
import { toast } from '../lib/toast.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { RepeatAccount } from './account-status.mjs';
import { confirmAction } from './dialog.mjs';
import { Icon } from './icons.mjs';
import { cancelJob, deleteJob } from './job-end.mjs';
import { PriorityDialog } from './job-priority.mjs';
import { RowAction, RowActions } from './row-actions.mjs';
import { SplitButton } from './split-button.mjs';
import { Toggletip } from './tooltip.mjs';

/** @import { ComponentChildren } from 'preact' */
/** @import { Change, Entry } from './notifications.mjs' */
/** @import { Project } from './project-link.mjs' */
/** @import { RefObject } from 'preact' */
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
 * @typedef {object} JobActionsProps
 * @property {boolean} [labelled] - Show button text and keep actions visible on phones
 * @property {any} job - The job
 * @property {() => void} reload - What to do after a change
 * @property {() => () => void} [beforeRemoval] - Capture queue focus before confirmation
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
  may('steer', { id: job.projectId }) &&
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

/** @typedef {JobActionsProps & {denied: string | null}} QueuedProps */

/**
 * Moves a queued job: a strip of arrows in a row, entries in a menu.
 * @param {QueuedProps} props - Job and whether it may be moved
 * @returns {Markup} The four moves
 */
const Moves = ({ job, reload, denied }) => {
  const menu = useContext(InMenu);
  const id = encodeURIComponent(job.id);
  const moves = MOVES.map(
    ([to, label]) =>
      html`<${RowAction}
        key=${to}
        icon=${to}
        label=${`${label}: ${job.title}`}
        title=${`${label}. ${MOVE_NOTE}`}
        text=${label}
        denied=${denied}
        onClick=${act(() => api.post(`/jobs/${id}/move`, { to }), `Moved ${to}.`, reload)}
      />`
  );
  return menu
    ? moves
    : html`<div
        class="job-moves control-row"
        data-size="small"
        role="group"
        aria-label="Reorder"
      >
        ${moves}
      </div>`;
};

/**
 * @param {QueuedProps} props - Job and whether it may be parked
 * @returns {Markup} Markup for “Park”.
 */
const Park = ({ job, reload, labelled, denied }) =>
  html`<${RowAction}
    labelled=${labelled}
    denied=${denied}
    label=${`Park ${job.title}`}
    onClick=${act(() => api.post(`/jobs/${encodeURIComponent(job.id)}/park`, {}), 'Job parked.', reload)}
    icon="pause"
    title="Park"
  />`;

/** The default rerun action with the option to pin its base commit, which are
 * two entries in a menu.
 * @param {{label: string, labelled: JobActionsProps['labelled'], fresh:boolean, run: (sameCommit: boolean,fresh?:boolean) => Promise<void>}} props
 * - Accessible name, whether to show the text and what reruns the job
 * @returns {Markup} Markup for “Run again”, or no content when hidden.
 */
const RerunChoice = ({ label, labelled, run, fresh }) => {
  const option = html`<${RowAction}
    labelled
    label=${fresh ? 'Start fresh' : 'Run again on the same commit'}
    title=${fresh ? 'Start fresh' : 'Run again on the same commit'}
    icon="rerun"
    onClick=${() => run(!fresh, fresh)}
  />`;
  if (useContext(InMenu)) {
    return html`<${RowAction}
        label=${label}
        title="Run again"
        icon="rerun"
        onClick=${() => run(false)}
      />${option}`;
  }
  return html`<${SplitButton}
    small
    iconOnly=${!labelled}
    label=${label}
    menuLabel=${fresh ? 'Run options' : 'Base options'}
    title="Run again"
    onClick=${() => run(false)}
    menu=${option}
    ><${Icon} name="rerun" />${labelled ? 'Run again' : null}<//
  >`;
};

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

/** How an approval ended that leaves its job waiting. */
const ENDED_WAITS = new Map([
  ['denied', 'was denied'],
  ['expired', 'expired'],
  ['cancelled', 'was withdrawn'],
]);

/**
 * @param {{kind:string,ref?:string,state?:string}} wait - One answer
 * @returns {string} What the job waits for, or how that ended
 */
const waitLine = ({ kind, ref, state }) => {
  const label = kind === 'runner' ? 'runner approval' : 'approval';
  const name = ref ? `${label} ${ref}` : label;
  const ended = ENDED_WAITS.get(state ?? '');
  return ended
    ? `${name[0]?.toUpperCase()}${name.slice(1)} ${ended}.`
    : `Waiting for ${name}.`;
};

/**
 * @param {any} job - Job that may wait for somebody's answer
 * @returns {boolean} Whether it does
 */
const isHeld = job => Boolean(job.waits?.length);

/** Why a job cannot run again now.
 * @param {any} job - The job
 * @param {string} [project] - The name of its project
 * @returns {string | null} The reason, or null when it can
 */
const againDenied = (job, project) => {
  const denied = deniedReason('queue', { id: job.projectId, name: project });
  if (denied) {
    return denied;
  }
  const waits = job.waits ?? [];
  // An admin may run a job without a runner approval, and no other wait.
  if (
    waits.length &&
    (!isAdmin() || waits.some((/** @type {any} */ w) => w.kind !== 'runner'))
  ) {
    return waits.map(waitLine).join(' ');
  }
  // Without an attempt left this asks for a copy, which the server refuses.
  return job.createdBy === 'review-triage' &&
    ['succeeded', 'failed'].includes(job.state) &&
    job.attempts >= job.maxAttempts
    ? 'The review loop starts triage itself.'
    : null;
};

/** @param {JobActionsProps['job']} job - Job being repeated
 * @returns {boolean} Whether a previous attempt could leave edits */
const canStartFresh = job =>
  job.mode === 'rw' &&
  job.state !== 'succeeded' &&
  job.kind !== 'review' &&
  job.createdBy !== 'merge-queue';

/** Render the same control in tables, notices and job details. A job that
 * waits or runs has none: there is nothing to run again yet.
 * @param {JobActionsProps} props - Job and refresh callbacks
 * @returns {Markup} The action
 */
export const runAgainAction = ({ job, project, reload, onRerun, labelled }) => {
  if (job.state !== 'parked' && !FINISHED.has(job.state)) {
    return null;
  }
  const held = isHeld(job);
  const denied = againDenied(job, project);
  /** @param {boolean} sameCommit - Pin the original base
   * @param {boolean} [startFresh] - Ignore earlier edits */
  const run = async (sameCommit, startFresh = false) => {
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
      {
        ...choice,
        ...(startFresh && { startFresh }),
        ...(sameCommit && { sameCommit }),
      }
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
  const fresh = !denied && canStartFresh(job);
  if (menu || fresh) {
    return html`<${RerunChoice}
      fresh=${fresh}
      label=${label}
      labelled=${labelled}
      run=${run}
    />`;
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
 * @returns {ComponentChildren} Look up the current state and permissions for a linked job.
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
 * Ends a job: cancels one that waits or runs, deletes a finished one.
 *
 * @param {QueuedProps} props - The job, what to do after, and whether the
 * person may
 * @returns {Markup} The button, last in its row or menu
 */
const endJob = ({
  job,
  reload,
  onDeleted,
  beforeRemoval,
  labelled,
  denied,
}) => {
  /** Cancels the job, unless the user backs out. */
  const cancel = async () => {
    const focus = beforeRemoval?.();
    const cancelled = await cancelJob(job);
    if (cancelled) {
      toast('Job cancelled.', 'ok');
      await reload();
      focus?.();
    }
  };
  /** Deletes the job, unless the user backs out. */
  const remove = async () => {
    const focus = beforeRemoval?.();
    const deleted = await deleteJob(job);
    if (deleted) {
      toast('Job deleted.', 'ok');
      await (onDeleted ?? reload)();
      focus?.();
    }
  };
  if (FINISHED.has(job.state)) {
    return may('manage', { id: job.projectId })
      ? html`<${RowAction}
          labelled=${labelled}
          danger
          opensDialog
          label=${`Delete ${job.title}`}
          onClick=${remove}
          icon="trash"
          title="Delete"
        />`
      : null;
  }
  if (!CANCELLABLE.has(job.state)) {
    return null;
  }
  const text = CANCEL_LABELS[job.state] ?? 'Cancel';
  return html`<${RowAction}
    labelled=${labelled}
    denied=${denied}
    danger
    opensDialog
    label=${labelled ? text : `Cancel job ${job.title}`}
    title=${labelled ? text : 'Cancel job'}
    onClick=${cancel}
    icon="cancel"
  />`;
};

/**
 * Queue controls for one job; which ones show depends on its state. Those
 * the signed-in person may not take say why; deleting shows only to who
 * manages the job's project. With words the rare ones sit in a menu; in a list all of them
 * move into one where the page is narrow.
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
  beforeRemoval,
  project,
  labelled,
}) => {
  const denied = deniedReason(QUEUE_RUNNERS, {
    id: job.projectId,
    name: project,
  });
  /** @type {RefObject<(() => void) | null>} */
  const priority = createRef();
  const queued = job.state === 'queued';
  const waiting = WAITING.has(job.state);
  const several = !labelled && (waiting || FINISHED.has(job.state));
  const menu = several ? `Actions for ${job.title}` : undefined;
  const action = { job, reload, labelled, denied };
  const rare = html`${queued && html`<${Moves} ...${action} />`}
  ${waiting && html`<${RowAction} opensDialog denied=${denied} icon="flag" title="Priority" label=${`Priority of ${job.title}`} onClick=${() => priority.current?.()} />`}`;

  return html`<${RowActions} overflow=${menu} key=${job.id}>
      ${runAgainAction({ job, project, reload, onRerun, labelled })}
      <${PushBranch} job=${job} reload=${reload} labelled=${labelled} />
      ${!labelled && rare} ${queued && html`<${Park} ...${action} />`}
      ${endJob({ ...action, onDeleted, beforeRemoval })}
      ${labelled && waiting && html`<${Toggletip} label="More actions" icon=${html`<${Icon} name="more" />`} closeOnSelect>${rare}<//>`}
    <//>
    ${waiting ? html`<${PriorityDialog} key=${`priority-${job.id}`} job=${job} reload=${reload} showRef=${priority} />` : null}`;
};

/**
 * @param {{title:string,row:Entry,project?:Project,change:Change}} props - Job notice
 * @returns {Markup} Markup for the related run again, or no content when hidden.
 */
export const JobNoticeAction = ({ row, project, change, title }) => {
  if (row.kind !== 'job') {
    return null;
  }
  const id = row.path.split('/').at(-1);
  if (row.state === 'parked') {
    return html`<${RelatedRunAgain} id=${id} />`;
  }
  /**
   * Mark the original notice read after the action succeeds.
   * @returns {unknown} Mark the original notice read after the action succeeds.
   */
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
