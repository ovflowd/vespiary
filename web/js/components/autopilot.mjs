import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { ActionButton, CopyButton } from './buttons.mjs';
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

/** @param {{pilot:any}} props - Work item progress */
const ReviewProgress = ({ pilot }) => {
  const counts = /** @type {number[]} */ (pilot.counts ?? []);
  const high = Math.max(1, ...counts);
  const bars = counts
    .map(count => '▁▂▃▄▅▆▇█'[Math.round((count / high) * 7)])
    .join('');
  return html` ${pilot.policy && html`<span class="muted small">${pilot.policy}</span>`}
  ${bars && html`<span class="small" role="img" aria-label=${`Blockers per round: ${counts.join(', ')}`}>${bars}</span> <span class="muted small">${pilot.trend}</span>`}`;
};

/** @param {{round:any}} props - Saved review attempt */
const Attempt = ({ round }) =>
  html`<li>
    <a href=${href(jobPath(round.reviewId))}>${round.verdict}</a> ·
    <code>${round.head}</code>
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
  return html`<${Card} title="Review">
    <${AutopilotBadge} job=${job} />
    ${pilot?.root && pilot.root !== job.id && html` <a href=${href(jobPath(pilot.root))}>Work and round history</a>`}
    <${History} pilot=${pilot} />
    ${active && isAdmin() && html`<${Controls} pilot=${pilot} change=${change} stop=${stop} />`}
  <//> `;
}

/** @param {string} status - Loop phase */
function statusLabel(status) {
  if (status === 'approved') {
    return 'ready to land';
  }
  return status === 'fixing' ? 'awaiting fix' : status;
}

/** @param {{pilot:any,change:(action:string)=>Promise<void>,stop:()=>Promise<void>}} props - Loop actions */
const Controls = ({ pilot, change, stop }) =>
  pilot
    ? html`<div class="row">
        <${ActionButton}
          onClick=${() => change(pilot.status === 'paused' ? 'resume' : 'pause')}
          >${pilot.status === 'paused' ? 'Resume loop' : 'Pause loop'}<//
        >
        <${ActionButton} class="danger" onClick=${() => change('cancel')}
          >Cancel loop<//
        >
      </div>`
    : html`<${ActionButton} onClick=${stop}>Stop autopilot<//>`;

/** @param {{pilot:any}} props - Persisted reports */
const History = ({ pilot }) => html`
  ${pilot?.extensions?.map((/** @type {any} */ grant) => html`<p>Round ${grant.round} extended automatically to ${grant.limit}. ${grant.reason}</p>`)}
  ${pilot?.reason && html`<p>${pilot.reason}</p>`}
  ${
    pilot?.followUps?.length > 0 &&
    html`<details>
      <summary>Filed follow-ups</summary>
      <pre>${pilot.followUps.join('\n\n')}</pre>
    </details>`
  }
  ${pilot?.approvedSha && html`<p>Approved <code>${pilot.approvedSha}</code></p>`}
  ${
    pilot?.history?.length > 0 &&
    html`<ol>
      ${pilot.history.map((/** @type {any} */ round) => html`<${Attempt} key=${round.reviewId} round=${round} />`)}
    </ol>`
  }
`;
