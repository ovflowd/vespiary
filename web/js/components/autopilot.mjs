import { useEffect, useRef, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href, jobPath, location } from '../lib/router.mjs';
import { ActionButton, CopyButton, IconActionButton } from './buttons.mjs';
import { Icon } from './icons.mjs';
import { Badge, Card } from './ui.mjs';

/** @param {any} pilot - Current review loop */
export const loopLabel = pilot =>
  `Review loop${pilot.round ? `: round ${pilot.round}/${pilot.limit}` : ''}${pilot.automatic ? ', extended automatically' : ''}${pilot.status ? `, ${statusLabel(pilot.status)}` : ''}`;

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
    ${round ?? 0} of ${limit}
    ${(automatic || extensions?.length > 0) && html`<${Badge} plain>Extended<//>`}
  </span>`;
};

/** @param {{sha:string}} props - Review target */
const Commit = ({ sha }) =>
  html`<code>${sha.slice(0, 7)}</code
    ><${CopyButton} compact text=${sha} label="Copy commit" />`;

/** @param {{round:any}} props - Saved review attempt */
const Attempt = ({ round }) =>
  html`<li>
    <a href=${href(jobPath(round.reviewId))}>${round.verdict}</a> ·
    ${round.head && html`<${Commit} sha=${round.head} />`}
    ${round.recurring?.length > 0 && html`<p>Recurring blockers ${round.recurring.join(', ')}</p>`}
    ${[...(round.responses ?? []), ...(round.rulings ?? [])].map(item => html`<p>${item.id} ${item.status} · ${item.detail}</p>`)}
    ${round.blockers.map(
      (/** @type {string} */ text) =>
        html`<details>
          <summary>Release blocker</summary>
          <pre>${text}</pre>
        </details>`
    )}
    ${round.findings
      ?.filter(
        /** @param {any} item - Finding decision */ item =>
          item.blocking && !item.blocks
      )
      .map(
        /** @param {any} item - Downgraded finding */ item =>
          html`<p>
            Downgraded by policy · ${item.rule} ·
            ${item.location.file}:${item.location.line}
          </p>`
      )}
    ${round.followUpIds?.map(
      /** @param {string} id - Filed finding */ id =>
        html`<p>
          <a href=${href(`/followups/${id}`)}
            >Filed follow-up ${id.slice(0, 8)}</a
          >
        </p>`
    )}
    ${round.triage && html`<p><a href=${href(jobPath(round.triage.jobId))}>Independent triage</a></p>`}
    ${round.minors.map(
      (/** @type {string} */ text) =>
        html`<details>
          <summary>MINOR follow-up</summary>
          <pre>${text}</pre>
          <${CopyButton} text=${text} label="Copy for issue" />
        </details>`
    )}
  </li>`;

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

/** @param {{job:any,reload:()=>void}} props - Job and refresh action */
export function ReviewHistory({ job, reload }) {
  const pilot = job.autopilot;
  const active = canStop(job, pilot);
  if (!pilot && !(active && isAdmin())) {
    return null;
  }
  /** Stop new rounds without cancelling existing jobs. */
  const stop = async () => {
    await api.post(`/jobs/${encodeURIComponent(job.id)}/stop-autopilot`, {});
    reload();
  };
  /** @param {string} action - Requested operation */
  const change = async action => {
    await api.post(`/jobs/${encodeURIComponent(job.id)}/review-loop`, {
      action,
    });
    reload();
  };
  if (!pilot) {
    return html`<${Card}
      title="Review loop"
      actions=${html`<${IconActionButton} icon="stop" label="Stop autopilot" onClick=${stop} />`}
    />`;
  }
  return html`<${Loop}
    key=${job.id}
    job=${job}
    pilot=${pilot}
    active=${active}
    change=${change}
  />`;
}

/** @param {{job:any,pilot:any,active:boolean,change:(action:string)=>Promise<void>}} props - Review series */
function Loop({ job, pilot, active, change }) {
  const child = pilot.root && pilot.root !== job.id;
  const linked = !child && location.value.query.has('rounds');
  const [open, setOpen] = useState(linked);
  const timeline = useRef(/** @type {HTMLDivElement|null} */ (null));
  useEffect(() => {
    if (linked) {
      timeline.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [linked]);
  const paused = pilot.status === 'paused';
  const owner = [
    'needs owner',
    'needs owner decision',
    'fix failed',
    'review cancelled',
    'stuck',
    'blocked',
    'review failed',
  ].includes(pilot.status);
  const waiting = paused ? 'Paused' : 'Needs owner';
  const progress = active ? 'Running' : 'Done';
  const state = paused || owner ? waiting : progress;
  const finishedTone = pilot.status === 'approved' ? 'ok' : 'neutral';
  const progressTone = active ? 'info' : finishedTone;
  const view = html`<${Icon} name="clock" /> View rounds`;
  const actions = html`
    <${Badge} tone=${paused || owner ? 'warn' : progressTone}>${state}<//>
    <${Rounds} pilot=${pilot} />
    <${ReviewProgress} pilot=${pilot} />
    <div class="row review-actions">
      ${child ? html`<a class="button ghost small" href=${href(`${jobPath(pilot.root)}?rounds`)}>${view}</a>` : html`<button type="button" class="ghost small" aria-expanded=${open} onClick=${() => setOpen(!open)}>${view}</button>`}
      ${active && isAdmin() && html`<${Controls} paused=${paused} change=${change} />`}
    </div>
  `;
  return html`<${Card}
    class="review-loop"
    title="Review loop"
    actions=${actions}
  >
    <p class="small muted">${description(job, pilot)}</p>
    ${open && html`<div ref=${timeline} class="review-history"><${History} pilot=${pilot} /></div>`}
  <//>`;
}

/** @param {any} job - Visible job
 * @param {any} pilot - Current phase */
function reviewTarget(job, pilot) {
  const reviewing = ['queued', 'leased', 'running', 'parked'].includes(
    job.state
  );
  const sha = reviewing ? job.metadata?.reviewCommit : undefined;
  const target = pilot.workId === job.id ? job.metadata?.commit : sha;
  return target ? html` on commit <${Commit} sha=${target} />` : '';
}

/** @param {any} job - Visible job
 * @param {any} pilot - Current phase */
function description(job, pilot) {
  const target = reviewTarget(job, pilot);
  switch (pilot.status) {
    case 'tie-break':
      return html`Tie-break review running${target}. The owner decides after
      this round if blockers remain.`;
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
      return 'Review approved. The work is ready to land.';
    case 'stopped':
      return 'The review loop was cancelled.';
    default:
      return `Review loop status: ${pilot.status}.`;
  }
}

/** @param {string} status - Loop phase */
function statusLabel(status) {
  if (status === 'approved') {
    return 'ready to land';
  }
  return status === 'fixing' ? 'awaiting fix' : status;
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
      icon="stop"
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
      <div class="row">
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

/** @param {{pilot:any}} props - Persisted reports */
const History = ({ pilot }) => html`
  ${!pilot.history?.length && html`<p>No completed rounds yet.</p>`}
  ${pilot?.extensions?.map((/** @type {any} */ grant) => html`<p>Round ${grant.round} extended automatically to ${grant.limit}. ${grant.reason}</p>`)}
  ${pilot?.reason && html`<p>${pilot.reason}</p>`}
  ${
    pilot?.followUps?.length > 0 &&
    html`<details>
      <summary>Filed follow-ups</summary>
      <pre>${pilot.followUps.join('\n\n')}</pre>
    </details>`
  }
  ${pilot?.approvedSha && html`<p>Approved <${Commit} sha=${pilot.approvedSha} /></p>`}
  ${
    pilot?.history?.length > 0 &&
    html`<ol>
      ${pilot.history.map((/** @type {any} */ round) => html`<${Attempt} key=${round.reviewId} round=${round} />`)}
    </ol>`
  }
`;
