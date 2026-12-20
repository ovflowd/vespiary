import { ActionButton } from '../components/buttons.mjs';
import { confirmAction } from '../components/dialog.mjs';
import { ProjectLink } from '../components/project-link.mjs';
import { JobTitle, TruncatedText } from '../components/truncated-text.mjs';
import { Card, ErrorNotice, Loaded } from '../components/ui.mjs';
import { UserLink } from '../components/user-link.mjs';
import { api } from '../lib/api.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { mergeEntries } from '../lib/merge-queue.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href, location, jobPath } from '../lib/router.mjs';
import { signIn } from '../lib/session.mjs';

/** Refresh positions and decisions while jobs run. */
export const useMergeQueue = () =>
  useResource(
    signal =>
      isAdmin() ? api.get('/merge-queue', { signal }) : Promise.resolve([]),
    [isAdmin()],
    { intervalMs: 10000 }
  );

/** @param {{approvals?:boolean}} props - Show project grants on Approvals. */
export function MergeQueue({ approvals = false }) {
  const resource = useMergeQueue();
  const projects = useResource(signal => api.get('/projects', { signal }), []);
  return html`<${MergeList}
    resource=${resource}
    projects=${projects.data?.projects}
    approvals=${approvals}
  />`;
}
/** @param {any} lane - Project and target branch
 * @param {any[]} projects - Visible projects */
const laneTitle = (lane, projects) =>
  html`<span class="job-line"
    ><${ProjectLink}
      project=${projects.find(p => p.id === lane.project)}
      fallback=${lane.name}
    />
    →
    <${TruncatedText} text=${lane.base}><span>${lane.base}</span><//></span
  >`;

/** @param {{resource:any,projects?:any[],approvals?:boolean}} props - Loaded queues */
export function MergeList({ resource, projects = [], approvals = false }) {
  /** @param {string} action - Command
   * @param {string} id - Project or job
   * @param {string} label - Visible name
   * @param {object} [extra] - Command arguments */
  const command = (action, id, label, extra = {}) =>
    html`<${ActionButton}
      onClick=${async () => {
        const changed = await applyCommand(action, id, extra);
        if (!changed) {
          return;
        }
        await resource.reload();
      }}
      >${label}<//
    >`;
  return html`<div class="stack">
    <${ErrorNotice} error=${resource.error} />
    <${Loaded} loading=${resource.loading}>
      ${!resource.data?.length && html`<p>Enable branch pushes and set a default branch on a Git project to use the merge queue.</p>`}
      ${resource.data?.map((/** @type {any} */ lane) => {
        const entries = mergeEntries([lane]);
        const blocked = entries.some(needsReconciliation);
        const paused = lane.paused || blocked;
        /** @type {typeof command} */
        const button = (action, id, label, extra) =>
          command(action, id, label, { base: lane.base, ...extra });
        return html`<${Card} key=${lane.key} title=${laneTitle(lane, projects)}>
          <p>
            ${paused ? 'Paused' : 'Active'} ·
            ${lane.grant?.until > Date.now() ? html`Approved by <${UserLink} actor=${lane.grant.actor} via="web" /> until ${new Date(lane.grant.until).toLocaleString()}` : 'Per-entry approval'}
          </p>
          ${
            approvals
              ? lane.approvalMode === 'standing' &&
                html`<p>
                    Allow automatic landing of work reviewed during the next
                    ${lane.approvalHours} h.
                  </p>
                  ${button('grant', lane.project, `Approve for ${lane.approvalHours} h`, { hours: lane.approvalHours })}
                  ${button('revoke', lane.project, 'Revoke')}`
              : pauseControl(lane, blocked, button)
          }
          ${!approvals && button(lane.automatic ? 'manual' : 'automatic', lane.project, lane.automatic ? 'Stop queuing reviewed work' : 'Queue reviewed work')}
          <p>
            ${lane.requireSignature ? 'Signature required' : 'Signature optional'}
            · ${lane.checks.length} configured checks
          </p>
          ${!approvals && !entries.length && html`<p>No reviewed jobs queued.</p>`}
          ${entries.map((/** @type {any} */ e) => {
            return visible(e, approvals) ? entryRow(e, button) : null;
          })}
        <//>`;
      })}
    <//>
  </div>`;
}
/** @param {{state:string}} e - Entry
 * @param {boolean} approvals - Only pending decisions */
function visible(e, approvals) {
  return e.state !== 'removed' && (!approvals || e.state === 'needs decision');
}

/** @param {any} e - Queue entry
 * @param {(action:string,id:string,label:string,extra?:object)=>any} button - Command control */
function entryRow(e, button) {
  return html`<article
    class="merge-entry"
    key=${e.id}
    ref=${(/** @type {HTMLElement|null} */ node) => {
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
    }}
  >
    <h3 class="job-line">
      ${e.position ? `#${e.position} ` : null}<${JobTitle}
        job=${e}
        href=${href(jobPath(e.id))}
      />
      · ${entryState(e)}
    </h3>
    <p>
      Reviewed <code>${e.head}</code> · Priority ${e.priority}
      ${e.depends.length ? ` · After ${e.depends.join(', ')}` : ''}
    </p>
    ${e.base && html`<p>Base <code>${e.base}</code></p>`}
    ${e.candidate && html`<p>${e.state === 'landed' ? 'Landed' : 'Candidate'} <code>${e.candidate}</code></p>`}
    ${e.observedBase && html`<p>Verified tip <code>${e.observedBase}</code></p>`}
    ${e.baseline && html`<p>Baseline · ${e.baseline.map((/** @type {string} */ v) => (v === 'ok' ? 'Passed' : `Failed ${v.slice(0, 10)}`)).join(', ') || 'No checks configured'}</p>`}
    ${e.reason && html`<p>${e.reason}</p>`}
    <p class="merge-links">
      <a href=${href(jobPath(e.review))}>Review</a>
      ${e.integration && html`<a href=${href(jobPath(e.integration))}>Integration log</a>`}
      ${e.checks?.map((/** @type {string} */ id, /** @type {number} */ i) => html` <a href=${href(jobPath(id))}>${i ? 'Candidate' : 'Baseline'} log</a> `)}
    </p>
    <div class="merge-links">
      ${e.state === 'waiting' && html`${button('up', e.id, 'Move up')} ${button('down', e.id, 'Move down')} ${button('priority', e.id, 'Raise priority', { priority: e.priority + 1 })}`}
      ${e.state === 'failed' && failureActions(e, button)}
      ${resolutionActions(e, button)}
      ${e.state === 'needs decision' && button('approve', e.id, 'Approve Land', { candidate: e.candidate, expected: e.base })}
    </div>
  </article>`;
}
/** @param {{resource:any,projects:any[]}} props - Shared queue data */
export const MergePanel = ({ resource, projects }) =>
  html`<div role="tabpanel" id="panel-merge" aria-labelledby="tab-merge">
    <${MergeList} projects=${projects} resource=${resource} />
  </div>`;

/** @param {any} e - Failed work
 * @param {(action:string,id:string,label:string)=>any} button - Command control */
function failureActions(e, button) {
  return html`${button('retry', e.id, 'Retry')}
  ${e.fix ? html`<a href=${href(jobPath(e.fix))}>Fix job</a>` : button('fix', e.id, 'Queue fix')}`;
}

/** @param {any} e - Approval state */
function entryState(e) {
  return e.state === 'needs decision' ? 'Needs approval' : e.state;
}

/** @param {any} e - Queue entry
 * @param {(action:string,id:string,label:string,extra?:object)=>any} button - Command control */
function resolutionActions(e, button) {
  if (!needsReconciliation(e)) {
    return (
      !['landed', 'landing'].includes(e.state) &&
      button('remove', e.id, 'Remove')
    );
  }
  return button('reconcile', e.id, 'Check remote history', {
    candidate: e.candidate,
  });
}

/**
 * @param {string} action - Queue command
 * @param {string} id - Project or job
 * @param {object} extra - Target and command arguments
 */
async function applyCommand(action, id, extra) {
  let outcome;
  if (action === 'reconcile') {
    outcome = await confirmOutcome(id, extra);
    if (!outcome) {
      return false;
    }
  }
  if (['approve', 'grant', 'reconcile'].includes(action)) {
    await signIn();
  }
  await api.post('/merge-queue', { action, id, ...extra, outcome });
  return true;
}

/** @param {string} id - Reviewed job
 * @param {object} extra - Target branch and candidate */
async function confirmOutcome(id, extra) {
  const { tip, outcome, explanation } = await api.post('/merge-queue', {
    action: 'inspect',
    id,
    ...extra,
  });
  const confirmed = await confirmAction({
    title: `Reconcile ${id}?`,
    body: html`<p>Remote tip <code>${tip}</code></p>
      <p>Verified outcome <code>${outcome}</code></p>
      <p>${explanation}</p>`,
    confirmLabel: outcome === 'not-landed' ? 'Requeue' : 'Mark as landed',
  });
  return confirmed ? outcome : undefined;
}

/** @param {{state:string}} entry - Queue entry */
function needsReconciliation(entry) {
  return ['unknown: verify', 'needs verification'].includes(entry.state);
}

/** @param {{project:string,paused:boolean}} lane - Project queue
 * @param {boolean} blocked - Pending reconciliation
 * @param {(action:string,id:string,label:string)=>any} button - Command control */
function pauseControl(lane, blocked, button) {
  if (blocked) {
    return html`<p>Needs owner reconciliation</p>`;
  }
  return button(
    lane.paused ? 'resume' : 'pause',
    lane.project,
    lane.paused ? 'Resume' : 'Pause'
  );
}
