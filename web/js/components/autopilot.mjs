import { useEffect, useRef, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { sentence } from '../lib/review-rounds.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href, jobPath, location } from '../lib/router.mjs';
import { ActionButton, IconActionButton } from './buttons.mjs';
import { Icon } from './icons.mjs';
import { RelatedRunAgain } from './job-actions.mjs';
import { FreshReview, OwnerActions } from './review-decisions.mjs';
import { ReviewProblem } from './review-problem.mjs';
import { ReviewCommit, ReviewRounds } from './review-rounds.mjs';
import { SkeletonText } from './skeleton.mjs';
import { Toggletip } from './tooltip.mjs';
import { Badge, Card } from './ui.mjs';

/** Accepting the findings ends the loop, but the merge queue still wants an
 * approved review. A blocker then remains in the last round.
 * @param {any} pilot - Review loop */
const accepted = pilot =>
  pilot.status === 'approved' && pilot.counts?.at(-1) > 0;

/** @param {any} pilot - Review loop */
export const loopStatus = pilot => {
  const text = [
    pilot.round && `Round ${pilot.round} of ${pilot.limit}`,
    pilot.automatic && 'extended automatically',
    pilot.status && statusLabel(pilot),
  ]
    .filter(Boolean)
    .join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/** @param {any} pilot - Current review loop */
export const loopLabel = pilot =>
  `Review loop${pilot.round ? `: round ${pilot.round}/${pilot.limit}` : ''}${pilot.automatic ? ', extended automatically' : ''}${pilot.status ? `, ${statusLabel(pilot)}` : ''}`;

/** @param {{job:any}} props - Work, review or fix */
export const AutopilotBadge = ({ job }) =>
  job.autopilot
    ? html` <${Badge} tone="info" plain=${true}>${loopLabel(job.autopilot)}<//>
        <${ReviewProgress} pilot=${job.autopilot} />`
    : null;

/** @param {{pilot:any}} props - Completed reviews */
const ReviewProgress = ({ pilot }) => {
  const counts = /** @type {number[]} */ (pilot.counts ?? []);
  if (!counts.length) {
    return null;
  }
  const high = Math.max(1, ...counts);
  const points = counts.map((count, i) => [
    counts.length === 1 ? 30 : 3 + (i * 54) / (counts.length - 1),
    19 - (count * 16) / high,
  ]);
  const label = `Blockers per round: ${counts.join(', ')}`;
  /** @type {Record<string,string[]>} */
  const trends = {
    converging: ['trendingDown', 'ok'],
    diverging: ['trendingUp', 'danger'],
  };
  const [icon, tone] = trends[pilot.trend] ?? ['minus', 'neutral'];
  return html`<span class="row review-trend">
    <${Badge} icon=${icon} tone=${tone} detail=${label}>${pilot.trend}<//>
    <svg width="60" height="22" role="img" aria-label=${label}>
      <polyline
        fill="none"
        stroke="currentColor"
        stroke-width="1.75"
        points=${points.join(' ')}
      />
      ${points.map(([x, y]) => html`<circle cx=${x} cy=${y} r="2" fill="currentColor" />`)}
    </svg>
  </span>`;
};

/** @param {{pilot:any}} props - Current round and grants */
const Rounds = ({ pilot }) => {
  const { round, limit, extensions, automatic } = pilot;
  if (!limit) {
    return null;
  }
  return html`<span class="row review-rounds small">
    <span class="review-track" aria-hidden="true">
      ${Array.from({ length: limit }, (_, i) => html`<span class=${i < round ? 'filled' : ''} data-extension=${extensions?.some((/** @type {any} */ grant) => grant.round === i) || undefined}></span>`)}
    </span>
    Round ${round ?? 0} of ${limit}
    ${(automatic || extensions?.length > 0) && html`<${Badge} plain>Extended<//>`}
  </span>`;
};

/** @param {any} job - Job
 * @param {any} pilot - Current status */
const canStop = (job, pilot) =>
  pilot
    ? [
        'paused',
        'needs owner',
        'tie-break',
        'triage',
        'pending',
        'reviewing',
        'fixing',
        'needs owner decision',
        'fix failed',
        'review cancelled',
      ].includes(pilot.status)
    : job.kind === 'agent' &&
      job.mode === 'rw' &&
      ['queued', 'leased', 'running', 'parked'].includes(job.state);

/** @param {{job:any}} props - Only the root job carries the round history. */
export function ReviewChip({ job }) {
  const pilot = job.autopilot;
  if (!pilot?.round && !pilot?.status) {
    return null;
  }
  const label = pilot.round
    ? loopLabel({ round: pilot.round, limit: pilot.limit })
    : `Review loop: ${statusLabel(pilot)}`;
  if (pilot.root && pilot.root !== job.id) {
    return html`<a class="badge info" href=${href(jobPath(pilot.root))}
      >${label}</a
    >`;
  }
  return html`<button
    class="badge info"
    aria-controls="review-history"
    onClick=${() => document.getElementById('review-history')?.focus()}
  >
    ${label}
  </button>`;
}

/** @param {{job:any,reload:()=>void}} props - Job and refresh action */
export function ReviewActions({ job, reload }) {
  const pilot = job.autopilot;
  const active = canStop(job, pilot) && isAdmin();
  /** Stop new rounds without cancelling existing jobs. */
  const stop = async () => {
    await api.post(`/jobs/${encodeURIComponent(job.id)}/stop-autopilot`, {});
    reload();
  };
  return html`${
    active &&
    html`<${Toggletip}
      label="Stop review"
      triggerClass="small icon review-stop"
      icon=${html`<${Icon} name="circleStop" />`}
    >
      ${(/** @type {()=>void} */ close) =>
        html`<p>
            Running child jobs will finish. The review loop will stop and no new
            rounds will start.
          </p>
          <div class="row control-row">
            <button onClick=${close}>Keep running</button>
            <${ActionButton}
              class="danger"
              onClick=${async () => {
                await stop();
                close();
              }}
              >Stop autopilot<//
            >
          </div>`}
    <//>`
  }`;
}

/** @param {{job:any,reload:()=>void,approval?:any}} props - Job and refresh action */
export function ReviewHistory({ job, reload, approval }) {
  if (!job) {
    return html`<${Card} title="Review loop"
      ><${SkeletonText} label="Loading review loop"
    /><//>`;
  }
  const pilot = job.autopilot;
  if (!pilot) {
    return null;
  }
  /** @param {string} action - Requested operation */
  const change = async action => {
    await api.post(`/jobs/${encodeURIComponent(job.id)}/review-loop`, {
      action,
    });
    reload();
  };
  return html`<${Loop}
    key=${job.id}
    job=${job}
    pilot=${pilot}
    active=${canStop(job, pilot)}
    reload=${reload}
    approval=${approval}
    change=${change}
  />`;
}

/** @param {{pilot:any,active:boolean,owner:boolean}} props - Current phase */
function LoopBadge({ pilot, active, owner }) {
  if (accepted(pilot)) {
    return html`<${Badge} tone="warn">Findings accepted<//>`;
  }
  const waiting = pilot.status === 'paused' || owner;
  const finishedTone = pilot.status === 'approved' ? 'ok' : 'neutral';
  const progressTone = active ? 'info' : finishedTone;
  return html`<${Badge} tone=${waiting ? 'warn' : progressTone}
    >${sentence(pilot.status || 'pending')}<//
  >`;
}

/** @param {{pilot:any,child:boolean,active:boolean,open:boolean,setOpen:(open:boolean)=>void,change:(action:string)=>Promise<void>,owner:boolean,approval:any,reload:()=>void}} props - Header actions */
function LoopHeader({
  pilot,
  child,
  active,
  open,
  setOpen,
  change,
  owner,
  approval,
  reload,
}) {
  const paused = pilot.status === 'paused';
  const policy = pilot.policy;
  const view = html`<${Icon} name="clock" /> View rounds`;
  return html`
    <${LoopBadge} pilot=${pilot} active=${active} owner=${owner} />
    ${policy && html`<${Badge} plain>${sentence(policy)} policy<//>`}
    <${Rounds} pilot=${pilot} />
    <${ReviewProgress} pilot=${pilot} />
    <div class="row review-actions control-row" data-size="small">
      ${!child && owner && isAdmin() && html`<${OwnerActions} approval=${approval} reload=${reload} />`}
      ${!child && accepted(pilot) && isAdmin() && html`<${FreshReview} id=${pilot.reviewId} reload=${reload} />`}
      ${child ? html`<a class="button ghost small" href=${href(`${jobPath(pilot.root)}?rounds`)}>${view}</a><${RelatedRunAgain} id=${pilot.root} />` : html`<button type="button" class="ghost small" aria-controls="review-history" aria-expanded=${open} onClick=${() => setOpen(!open)}>${open ? 'Hide rounds' : view}</button>`}
      ${active && isAdmin() && html`<${Controls} paused=${paused} change=${change} />`}
    </div>
  `;
}
/** @param {{job:any,pilot:any,reload:()=>void,approval?:any,active:boolean,change:(action:string)=>Promise<void>}} props - Review series */
function Loop({ job, pilot, active, change, reload, approval }) {
  const child = pilot.root && pilot.root !== job.id;
  const linked = !child && location.value.query.has('rounds');
  const [open, setOpen] = useState(true);
  const timeline = useRef(/** @type {HTMLDivElement|null} */ (null));
  useEffect(() => {
    if (linked) {
      timeline.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [linked]);
  const owner = [
    'needs owner',
    'needs owner decision',
    'fix failed',
    'review cancelled',
    'stuck',
    'blocked',
    'review failed',
  ].includes(pilot.status);

  const reason = pilot.reason;
  const publish =
    pilot.status === 'stuck' && /^Could not publish /i.test(reason);
  return html`<${Card}
    class="review-loop"
    title="Review loop"
    actions=${html`<${LoopHeader} ...${{ pilot, child, active, open, setOpen, change, owner, approval, reload }} />`}
  >
    <p>
      ${publish ? 'Waiting on you: the branch could not be published.' : description(job, pilot)}
    </p>
    <${ReviewProblem}
      publish=${publish}
      job=${job}
      owner=${owner}
      reload=${reload}
    />
    ${
      !child &&
      html`<div
        id="review-history"
        tabindex="-1"
        ref=${timeline}
        onFocus=${() => setOpen(true)}
      >
        <span class="sr-only">${loopLabel(pilot)}</span>
        ${open && html`<div class="review-history"><${ReviewRounds} commitRoot=${job.commitRoot} pilot=${pilot} job=${job} /></div>`}
      </div>`
    }
  <//>`;
}

/** @param {any} job - Visible job
 * @param {any} pilot - Current phase */
function reviewTarget({ state, metadata, id }, pilot) {
  const reviewing = ['queued', 'leased', 'running', 'parked'].includes(state);
  const sha = reviewing ? metadata?.reviewCommit : undefined;
  const target = pilot.workId === id ? metadata?.commit : sha;
  return target ? html` on commit <${ReviewCommit} sha=${target} />` : '';
}

/** @param {any} pilot - Ended loop */
const stopped = ({ reason = 'The review loop stopped.' }) => reason;

/** @param {any} job - Visible job
 * @param {any} pilot - Current phase */
function description(job, pilot) {
  const target = reviewTarget(job, pilot);
  switch (pilot.status) {
    case 'tie-break':
      return html`An independent tie-break review is running${target}.`;
    case 'reviewing':
      return html`Review running${target}.`;
    case 'triage':
      return 'An independent reviewer is checking the remaining blockers.';
    case 'fixing':
      return 'The agent is fixing review blockers.';
    case 'pending':
      return 'Waiting for the next review to start.';
    case 'paused':
      return 'No new rounds will start until you resume the loop.';
    case 'needs owner':
    case 'needs owner decision':
      return 'The owner needs to decide how to proceed.';
    case 'approved':
      return accepted(pilot)
        ? 'Findings accepted. The merge queue still needs a fresh approved review of this commit.'
        : 'Review approved. The work is ready to land.';
    case 'stopped':
      return stopped(pilot);
    case 'fix failed':
      return 'The fix failed. Check the fix job before continuing.';
    case 'review cancelled':
      return 'The reviewer stopped before returning a verdict.';
    case 'superseded':
      return 'A newer job replaced this review.';
    default:
      return 'The loop could not continue. Check the latest review job.';
  }
}

/** @param {any} pilot - Review loop */
function statusLabel(pilot) {
  if (pilot.status === 'approved') {
    return accepted(pilot) ? 'findings accepted' : 'ready to land';
  }
  return pilot.status === 'fixing' ? 'awaiting fix' : pilot.status;
}

/** @param {{paused:boolean,change:(action:string)=>Promise<void>}} props - Loop actions */
function Controls({ paused, change }) {
  const panel = useRef(/** @type {HTMLDivElement|null} */ (null));
  return html`
    <${IconActionButton}
      icon=${paused ? 'play' : 'pause'}
      label=${paused ? 'Resume loop' : 'Pause loop'}
      onClick=${() => change(paused ? 'resume' : 'pause')}
    />
    <${IconActionButton}
      icon="circleStop"
      label="Cancel loop"
      onClick=${() => panel.current?.showPopover()}
    />
    <div
      popover="auto"
      ref=${panel}
      role="dialog"
      aria-label="Cancel review loop"
      class="card review-cancel"
    >
      <strong>Cancel review loop?</strong>
      <p>
        This stops future rounds, cancels any active review, triage or fix job
        and withdraws pending owner requests.
      </p>
      <div class="row control-row">
        <button
          type="button"
          class="small"
          autofocus
          onClick=${() => panel.current?.hidePopover()}
        >
          Keep loop
        </button>
        <${ActionButton} class="small danger" onClick=${() => change('cancel')}
          >Cancel loop<//
        >
      </div>
    </div>
  `;
}
