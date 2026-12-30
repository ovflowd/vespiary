import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { Disclosure } from '../../components/disclosure.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { Card } from '../../components/ui/card.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { sentenceCase } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/** @import { Markup, Tone } from '../../types.d.ts' */

/**
 * Shows the frozen plan while it runs and allows a fresh dry run afterwards.
 * @returns {Markup} Rollout status and controls or a status loading error
 */
export const ClusterUpdate = () => {
  const [preview, setPreview] = useState(false);
  const status = useResource(
    () =>
      api.post('/updates/cluster', { action: preview ? 'preview' : 'status' }),
    [preview],
    { events: ['changed.updates', 'node.*'], intervalMs: 60_000 }
  );
  const plan = status.data;
  if (!plan) {
    return html`<${ErrorNotice}
      error=${status.error}
      retry=${status.reload}
    />`;
  }
  /** Sends one change and refreshes the durable state.
   * @param {string} action - Control
   * @param {string} [node] - Optional single node
   */
  const change = async (action, node) => {
    await api.post('/updates/cluster', {
      action,
      node,
      version:
        action === 'start' && (!node || node === plan.primary)
          ? plan.version
          : undefined,
    });
    setPreview(false);
    await status.reload();
  };
  return html`<${ClusterCard}
    plan=${plan}
    status=${status}
    preview=${preview}
    setPreview=${setPreview}
    change=${change}
  />`;
};

/** @typedef {{id:string,name:string,from:string,state:string,channel:string,steps:string[],detail?:string}} NodeStep */

/** Rollouts still under way. */
const BUSY = new Set(['running', 'paused', 'cancelling']);

/** States of a node that runs the target version. */
const DONE = new Set(['current', 'healthy']);

/** States of a node that needs a look, also when it runs the version. */
const TROUBLED = new Set(['failed', 'timeout', 'blocked', 'rolled-back']);

/** @type {Record<string, string>} */
const PROGRESS = {
  running: 'Updating',
  paused: 'Paused',
  cancelling: 'Stopping',
  cancelled: 'Cancelled',
  failed: 'Failed',
};

/**
 * @param {{plan:{version:string,status:string,nodes:NodeStep[]},status:any,preview:boolean,setPreview:(value:boolean)=>void,change:(action:string,node?:string)=>Promise<void>}} props - Loaded rollout
 * @returns {Markup} Cluster update progress, node versions, and rollout
 * controls
 */
export const ClusterCard = ({ plan, status, preview, setPreview, change }) => {
  const busy = BUSY.has(plan.status);
  const due = plan.nodes.filter(
    row =>
      !DONE.has(row.state) &&
      (busy || TROUBLED.has(row.state) || row.from !== plan.version)
  );
  if (due.length === 0 && plan.status !== 'failed') {
    return html`<${UpToDate} plan=${plan} error=${status.error} />`;
  }

  const done = plan.nodes.length - due.length;
  const progress = [
    PROGRESS[plan.status],
    `${done} of ${plan.nodes.length} nodes up to date`,
  ].filter(Boolean);
  return html`<${Card}
    class="cluster-update"
    title=${html`Update the cluster to Vespiary ${plan.version}
      <span class="small muted">${progress.join(' · ')}</span>`}
    actions=${html`<${RolloutActions} ...${{ plan, due, busy, preview, setPreview, change }} />`}
  >
    <${ErrorNotice} error=${status.error} retry=${status.reload} />
    <p class="muted small">
      The primary updates first, then one satellite at a time.
    </p>
    <ul class="cluster-nodes" aria-label="Cluster nodes">
      ${plan.nodes.map(
        row =>
          html`<${ClusterRow}
            key=${row.id}
            row=${row}
            version=${plan.version}
            change=${change}
            selectable=${plan.status === 'preview' && due.length > 1 && due.includes(row)}
            busy=${busy}
            stopped=${['cancelled', 'failed', 'complete'].includes(plan.status)}
          />`
      )}
    </ul>
    <${PlannedSteps} nodes=${due} />
  <//>`;
};

/**
 * One slim line once every node runs the version, as for a node with nothing
 * to update. A single node says it in its own card.
 *
 * @param {{plan:{version:string,nodes:NodeStep[]},error?:Error|null}} props - Rollout and a failed read
 * @returns {Markup} The current version summary with any status error
 */
const UpToDate = ({ plan, error }) =>
  html`<${ErrorNotice} error=${error} /> ${
      plan.nodes.length > 1 &&
      html`<section class="card slim-row" aria-label="Vespiary: up to date">
        <span class="row"
          ><strong>Vespiary</strong> <${Badge} tone="ok">Up to date<//></span
        >
        <span class="muted small">${plan.version} on every node</span>
      </section>`
    }`;

/**
 * Controls of a rollout under way, or what starts the next one.
 * @param {{plan:{status:string},due:NodeStep[],busy:boolean,preview:boolean,setPreview:(value:boolean)=>void,change:(action:string)=>Promise<void>}} props - Rollout and its changes
 * @returns {Markup} The controls allowed for the rollout's current state
 */
const RolloutActions = ({ plan, due, busy, preview, setPreview, change }) => {
  if (busy) {
    const paused = plan.status === 'paused';
    return (
      plan.status !== 'cancelling' &&
      html`<${ActionButton} onClick=${() => change(paused ? 'resume' : 'pause')}
          >${paused ? 'Resume' : 'Pause'}<//
        >
        <${ActionButton} onClick=${() => change('cancel')}>Cancel<//>`
    );
  }
  if (plan.status !== 'preview') {
    return html`<${ActionButton} onClick=${() => setPreview(true)}
      >Plan again<//
    >`;
  }
  return html`${preview && html`<${ActionButton} onClick=${() => setPreview(false)}>Close plan<//>`}
  ${due.some(canStart) && html`<${ActionButton} onClick=${() => change('start')}>Update all<//>`}`;
};

/**
 * @param {{nodes:NodeStep[]}} props - Steps in rollout order
 * @returns {Markup} The planned node updates, when the list is nonempty
 */
const PlannedSteps = ({ nodes }) => {
  const planned = nodes.filter(row => row.steps.length);
  return (
    planned.length > 0 &&
    html`<${Disclosure} label="Planned steps">
      ${planned.map(
        row =>
          html`<div key=${row.id}>
            <strong>${row.name}</strong>
            <ol>
              ${row.steps.map(step => html`<li>${step}</li>`)}
            </ol>
          </div>`
      )}
    <//>`
  );
};

/** Why a node cannot install a release by itself. */
const NO_INSTALLER = /** @type {Record<string, string>} */ ({
  unavailable:
    'Nothing here can install a release. On systemd, run sudo vespiary install system-updates on this node. For Docker, use the supervised Vespiary image.',
  unknown:
    'The satellite has not said yet how it installs releases. Wait for its next report, then check its connection.',
});

/**
 * @param {NodeStep} row - A node to update
 * @returns {boolean} Whether the waiting node has a supported installer
 */
const canStart = row =>
  row.state === 'waiting' && !Object.hasOwn(NO_INSTALLER, row.channel);

/** @type {Record<string, [Tone, string, string?]>} */
const STATES = {
  current: ['ok', 'Up to date'],
  healthy: ['ok', 'Updated'],
  waiting: ['neutral', 'Waiting'],
  template: [
    'warn',
    'Update in Coder',
    'Update the Coder workspace template and rebuild.',
  ],
  offline: ['warn', 'Offline', 'Skipped. Update it once it is back.'],
  draining: ['info', 'Finishing jobs'],
  installing: ['info', 'Installing'],
  checking: ['info', 'Checking'],
  blocked: ['warn', 'Blocked', 'Resolve the blocker and plan again.'],
  failed: ['danger', 'Failed', 'Check the logs of the node.'],
  timeout: ['danger', 'Timed out', 'Its jobs did not finish in time.'],
  'rolled-back': ['warn', 'Rolled back', 'It runs its previous version again.'],
  cancelled: ['neutral', 'Cancelled'],
};

/**
 * How a node stands in the rollout, and what helps when it cannot go on.
 * @param {NodeStep} row - The node
 * @param {{version:string,busy:boolean,stopped:boolean}} rollout - Target and stage
 * @returns {[Tone, string, string?]} Tone, words and advice
 */
const nodeState = (row, { version, busy, stopped }) => {
  if (row.state !== 'waiting') {
    return STATES[row.state] ?? ['neutral', sentenceCase(row.state)];
  }
  if (row.from === version && !busy) {
    return STATES.current;
  }
  if (row.from !== version && Object.hasOwn(NO_INSTALLER, row.channel)) {
    return ['warn', 'Needs setup', NO_INSTALLER[row.channel]];
  }
  if (stopped) {
    return ['neutral', 'Not started'];
  }
  return busy ? STATES.waiting : ['warn', 'Update available'];
};

/**
 * @param {{row:NodeStep,version:string,selectable:boolean,busy:boolean,stopped:boolean,change:(action:string,node:string)=>Promise<void>}} props - Node progress
 * @returns {Markup} A node's rollout state, version, and available controls
 */
const ClusterRow = ({ row, version, selectable, busy, stopped, change }) => {
  const [tone, label, advice] = nodeState(row, { version, busy, stopped });
  return html`<li>
    <strong>${row.name}</strong>
    <span class="version">${row.state === 'healthy' ? version : row.from}</span>
    <div class="row"><${Badge} tone=${tone}>${label}<//></div>
    ${
      selectable &&
      canStart(row) &&
      html`<${ActionButton}
        class="small"
        label=${`Update ${row.name}`}
        onClick=${() => change('start', row.id)}
        >Update<//
      >`
    }
    ${row.detail && html`<span role="alert" class="small">${row.detail}</span>`}
    ${!row.detail && advice && html`<span class="muted small cluster-advice">${advice}</span>`}
  </li>`;
};
