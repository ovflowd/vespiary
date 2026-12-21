import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import { Card, ErrorNotice } from '../../components/ui.mjs';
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

/**
 * @param {{plan:any,status:any,preview:boolean,setPreview:(value:boolean)=>void,change:(action:string,node?:string)=>Promise<void>}} props - Loaded rollout
 */
const ClusterCard = ({ plan, status, preview, setPreview, change }) => {
  const busy = ['running', 'paused', 'cancelling'].includes(plan.status);
  const done = plan.nodes.filter((/** @type {any} */ row) =>
    ['healthy', 'current'].includes(row.state)
  ).length;
  return html`<${Card} title="Cluster update">
    <div class="stack">
      <${ErrorNotice} error=${status.error} retry=${status.reload} />
      <div class="row wrap">
        <strong>Vespiary ${plan.version} · ${plan.status}</strong>
        <span>${done} of ${plan.nodes.length} ready</span>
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
      </div>
      <p class="muted small">
        Primary first, then one satellite at a time. Updating a single satellite
        installs the running primary version.
      </p>
      ${plan.nodes.map(
        (/** @type {any} */ row) =>
          html`<${ClusterRow}
            key=${row.id}
            row=${row}
            preview=${preview}
            change=${change}
            selectable=${!busy && plan.status === 'preview'}
          />`
      )}
    </div><//
  >`;
};

/**
 * @param {{row:any,preview:boolean,selectable:boolean,change:(action:string,node:string)=>Promise<void>}} props - Node progress
 */
const ClusterRow = ({ row, preview, selectable, change }) =>
  html` <div key=${row.id}>
    <div class="row wrap">
      <strong>${row.name}</strong> ${row.from} · ${row.channel} · ${row.state}
      ${selectable && row.state === 'waiting' && html`<${ActionButton} onClick=${() => change('start', row.id)}>Update this node<//>`}
    </div>
    ${row.detail && html`<p role="alert">${row.detail}</p>`}
    ${
      (preview || row.state === 'template' || row.channel === 'unavailable') &&
      html`<ol>
        ${row.steps.map((/** @type {string} */ step) => html`<li>${step}</li>`)}
      </ol>`
    }
  </div>`;
