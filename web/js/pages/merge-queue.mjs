import { useState } from 'preact/hooks';

import { ActionButton } from '../components/buttons.mjs';
import { SelectField } from '../components/fields.mjs';
import { Icon } from '../components/icons.mjs';
import { TabPanel } from '../components/tabs.mjs';
import { Card, Empty, ErrorNotice, Loaded } from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { mergeEntries } from '../lib/merge-queue.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href, location, jobPath } from '../lib/router.mjs';
import { signIn } from '../lib/session.mjs';

/** @typedef {{id:string,name:string,sourceKind:string}} Project */

/**
 * Open the editor for the selected Git project, including from Approvals
 * where the project list isn't already loaded.
 * @param {{projects?:Project[]}} props - Queue filter options
 */
function MergeSetup({ projects }) {
  const [selected, select] = useState(location.value.query.get('project'));
  const list = useResource(
    signal =>
      projects
        ? Promise.resolve({ projects })
        : api.get('/projects', { signal }),
    [Boolean(projects)]
  );
  /** @type {Project[]} */
  const candidates = projects ?? list.data?.projects ?? [];
  const git = candidates.filter(item => item.sourceKind === 'git');
  const project =
    git.find(item => item.id === selected) ??
    git.find(item => item.name === selected) ??
    git[0];
  return html`<${Card} label="Merge queue setup">
    <${Empty} title=${html`<${Icon} name="queue" /> Merge queue is not set up`}>
      <p>
        Enable branch pushes and set a default branch on a Git project. Then
        expand Merge queue and select Enabled.
      </p>
      <${ErrorNotice} error=${list.error} retry=${list.reload} />
      <div class="row filters">
        ${git.length > 1 && html`<${SelectField} label="Project" value=${project.id} onChange=${select} options=${git.map(item => ({ label: item.name, value: item.id }))} />`}
        <a
          class="button primary"
          href=${href(project ? `/projects?edit=${encodeURIComponent(project.id)}` : '/projects')}
          >Open Git settings</a
        >
      </div>
    <//><//
  >`;
}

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
  return html`<${MergeList} resource=${resource} approvals=${approvals} />`;
}
/** @param {{resource:any,projects?:Project[],approvals?:boolean}} props - Loaded queues */
export function MergeList({ resource, projects, approvals = false }) {
  /** @param {string} action - Command
   * @param {string} id - Project or job
   * @param {string} label - Visible name
   * @param {object} [extra] - Command arguments */
  const command = (action, id, label, extra = {}) =>
    html`<${ActionButton}
      onClick=${async () => {
        if (['approve', 'grant', 'reconcile'].includes(action)) {
          await signIn();
        }
        await api.post('/merge-queue', { action, id, ...extra });
        await resource.reload();
      }}
      >${label}<//
    >`;
  return html`<div class="stack">
    <${ErrorNotice} error=${resource.error} />
    <${Loaded} loading=${resource.loading}>
      ${resource.data?.length === 0 && html`<${MergeSetup} projects=${projects} />`}
      ${resource.data?.map((/** @type {any} */ lane) => {
        const entries = mergeEntries([lane]);
        /** @type {typeof command} */
        const button = (action, id, label, extra) =>
          command(action, id, label, { base: lane.base, ...extra });
        return html`<${Card}
          key=${lane.key}
          title=${`${lane.name} → ${lane.base}`}
        >
          <p>
            ${lane.paused ? 'Paused' : 'Active'} ·
            ${lane.grant?.until > Date.now() ? `Approved by ${lane.grant.actor} until ${new Date(lane.grant.until).toLocaleString()}` : 'Per-entry approval'}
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
              : button(
                  lane.paused ? 'resume' : 'pause',
                  lane.project,
                  lane.paused ? 'Resume' : 'Pause'
                )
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
    <h3>
      ${e.position ? `#${e.position} ` : null}<a href=${href(jobPath(e.id))}
        >${e.id}</a
      >
      · ${entryState(e)}
    </h3>
    <p>
      Reviewed <code>${e.head}</code> · Priority ${e.priority}
      ${e.depends.length ? ` · After ${e.depends.join(', ')}` : ''}
    </p>
    ${e.base && html`<p>Base <code>${e.base}</code></p>`}
    ${e.candidate && html`<p>${e.state === 'landed' ? 'Landed' : 'Candidate'} <code>${e.candidate}</code></p>`}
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
      ${recoveryActions(e, button)}
      ${e.state === 'needs decision' && button('approve', e.id, 'Approve Land', { candidate: e.candidate, expected: e.base })}
      ${!['landed', 'landing'].includes(e.state) && button('remove', e.id, 'Remove')}
    </div>
  </article>`;
}
/** @param {{resource:any,projects:Project[]}} props - Shared queue data and project choices */
export const MergePanel = ({ resource, projects }) =>
  html`<${TabPanel} id="merge">
    <${MergeList} resource=${resource} projects=${projects} />
  <//>`;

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
function recoveryActions(e, button) {
  if (e.state !== 'unknown: verify') {
    return null;
  }
  return html`${button('reconcile', e.id, 'Mark as landed', { candidate: e.candidate, outcome: 'landed' })}
  ${button('reconcile', e.id, 'Mark as not landed', { candidate: e.candidate, outcome: 'not-landed' })}`;
}
