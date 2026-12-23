import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import { Disclosure } from '../../components/disclosure.mjs';
import { Badge, Card, ErrorNotice } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';

/**
 * Shows the frozen plan while it runs and allows a fresh dry run afterwards.
 */
export const ClusterUpdate = () => {
  const [preview, setPreview] = useState(false);
  const status = useResource(
    () =>
      api.post('/updates/cluster', { action: preview ? 'preview' : 'status' }),
    [preview],
    { intervalMs: 5000 }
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

/**
 * @param {{plan:{version:string,status:string,nodes:NodeStep[]},status:any,preview:boolean,setPreview:(value:boolean)=>void,change:(action:string,node?:string)=>Promise<void>}} props - Loaded rollout
 */
export const ClusterCard = ({ plan, status, preview, setPreview, change }) => {
  const busy = ['running', 'paused', 'cancelling'].includes(plan.status);
  const done = plan.nodes.filter(row =>
    ['healthy', 'current'].includes(row.state)
  ).length;
  const actions = html`
    ${
      busy
        ? plan.status !== 'cancelling' &&
          html` <${ActionButton}
              onClick=${() => change(plan.status === 'paused' ? 'resume' : 'pause')}
              >${plan.status === 'paused' ? 'Resume' : 'Pause'}<//
            >
            <${ActionButton} onClick=${() => change('cancel')}>Cancel<//>`
        : html` <${ActionButton} onClick=${() => setPreview(!preview)}
              >${preview ? 'Close preview' : 'Dry-run preview'}<//
            >
            ${plan.status === 'preview' && html`<${ActionButton} onClick=${() => change('start')}>Update all<//>`}`
    }
  `;
  return html`<${Card}
    class="cluster-update"
    actions=${actions}
    title=${html`Cluster update
      <span class="small">Vespiary ${plan.version} · ${plan.status}</span>
      <span class="small muted">${done} of ${plan.nodes.length} ready</span>`}
  >
    <${ErrorNotice} error=${status.error} retry=${status.reload} />
    <p class="muted small">
      Primary first, then one satellite at a time. A single satellite gets the
      running primary version.
    </p>
    <ul class="cluster-nodes" aria-label="Cluster nodes">
      ${plan.nodes.map(
        row =>
          html`<${ClusterRow}
            key=${row.id}
            row=${row}
            version=${plan.version}
            change=${change}
            selectable=${plan.status === 'preview'}
            stopped=${['cancelled', 'failed', 'complete'].includes(plan.status)}
          />`
      )}
    </ul>
    <${PlannedSteps} nodes=${plan.nodes} />
  <//>`;
};

/** @param {{nodes:NodeStep[]}} props - Steps in rollout order */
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

/** @type {Record<string, string>} */
const channels = {
  unavailable:
    'No supported installer detected. On systemd, run sudo vespiary install system-updates on this node. For Docker, use the supervised Vespiary image.',
  unknown:
    'The satellite has not reported its update channel. Wait for the next sync, then check its connection and rollout support.',
  docker: 'The Docker supervisor installs releases.',
  systemd: 'The system update helper installs releases.',
  coder: 'The Coder workspace template controls the version.',
};

/** @type {Record<string, [import('../../types.d.ts').Tone, string]>} */
const states = {
  current: ['ok', 'Already running the target version.'],
  healthy: ['ok', 'Passed the post-update checks.'],
  waiting: ['neutral', 'Waiting for its turn in the rollout.'],
  template: ['warn', 'Update the Coder workspace template and rebuild.'],
  offline: [
    'warn',
    'Not connected, so it is skipped. Update it once it is back.',
  ],
  draining: ['info', 'Waiting for jobs and runners to finish.'],
  installing: ['info', 'Installing the release and restarting the daemon.'],
  checking: ['info', 'Verifying the version, doctor checks and transport.'],
  blocked: ['warn', 'Resolve the blocker and preview again.'],
  failed: ['danger', 'The update failed. Check the node logs.'],
  timeout: ['danger', 'The node did not drain in time.'],
  'rolled-back': ['warn', 'The previous version was restored.'],
  cancelled: ['neutral', 'The rollout was cancelled.'],
};

/**
 * @param {{row:NodeStep,version:string,selectable:boolean,stopped:boolean,change:(action:string,node:string)=>Promise<void>}} props - Node progress
 */
const ClusterRow = ({ row, version, selectable, stopped, change }) => {
  const missing = ['unknown', 'unavailable'].includes(row.channel);
  const [tone, reason] = states[row.state] ?? ['neutral', row.state];
  let detail = row.detail || reason;
  const skipped = stopped && row.state === 'waiting';
  if (skipped) {
    detail = row.detail || 'The rollout ended before this node started.';
  } else if (row.state === 'waiting') {
    if (row.from === version) {
      detail =
        'Already at the target version. Waiting for primary health checks only.';
    } else if (missing) {
      detail = channels[row.channel];
    }
  }
  return html`<li>
    <strong>${row.name}</strong>
    <span class="version">${row.from}</span>
    <div class="row control-row wrap">
      <${Badge}
        tone=${missing && row.from !== version ? 'warn' : 'neutral'}
        detail=${channels[row.channel]}
        >${row.channel}<//
      >
      <${Badge} tone=${tone} detail=${detail}
        >${skipped ? 'not started' : row.state}<//
      >
    </div>
    ${
      selectable &&
      row.state === 'waiting' &&
      html`<${ActionButton}
        class="small"
        label=${`Update ${row.name}`}
        onClick=${() => change('start', row.id)}
        >Update<//
      >`
    }
    ${row.detail && html`<span role="alert" class="small">${row.detail}</span>`}
  </li>`;
};
