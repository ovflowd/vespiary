import { useState } from 'preact/hooks';

import { ProjectLink } from '../../components/project-link.mjs';
import { RowAction } from '../../components/row-actions.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import { TruncatedText } from '../../components/truncated-text.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { pageAllowed } from '../../lib/rights.mjs';
import { href } from '../../lib/router.mjs';
import { toastError } from '../../lib/toast.mjs';
import { GrantControls } from './grant-controls.mjs';
import { iconLink, laneRights } from './merge-actions.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @typedef {(action:string,items?:any[],extra?:object)=>Promise<void>} Run */

/** Whether reviewed work joins by itself. A project has one switch, which each
 * of its queues shows.
 * @param {{lane:any,run:Run}} props - Queue and its commands
 * @returns {Markup} The toggle for queueing reviewed work automatically
 */
function Automatic({ lane, run }) {
  const [busy, setBusy] = useState(false);
  /** Changes it once, however often someone clicks meanwhile. */
  const toggle = async () => {
    if (busy) {
      return;
    }
    setBusy(true);
    try {
      await run(lane.automatic ? 'manual' : 'automatic');
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };
  return html`<label class="merge-automatic small">
    <span>Queue reviewed work</span>
    <${Tooltip}
      content="Work joins this queue once its review approves it"
      toggleOnClick=${false}
      ><button
        type="button"
        role="switch"
        class="preference-switch"
        aria-label="Queue reviewed work"
        aria-checked=${String(Boolean(lane.automatic))}
        aria-busy=${busy ? 'true' : undefined}
        onClick=${toggle}
      ></button
    ><//>
    <span class="muted" aria-hidden="true"
      >${lane.automatic ? 'On' : 'Off'}</span
    >
  </label>`;
}

/**
 * @param {{lane:any,run:Run,paused:boolean,blocked:boolean}} props - Queue and whether it has to stay paused
 * @returns {Markup} The lane's processing and approval controls
 */
const Controls = ({ lane, run, paused, blocked }) => {
  const pause = paused ? 'Resume' : 'Pause';
  return html`${!blocked && laneRights(lane).runs && html`<${RowAction} label=${pause} title=${pause} icon=${paused ? 'play' : 'pause'} onClick=${() => run(paused ? 'resume' : 'pause')} />`}
  ${pageAllowed('/settings') && iconLink(href(`/settings/mergeQueue?project=${encodeURIComponent(lane.project)}`), 'settings', 'Merge queue settings')}`;
};

/**
 * @param {{lane:any,project:any,paused:boolean,landing:boolean,blocked:boolean,approvals:boolean,reload:()=>Promise<void>,run:Run}} props - Branch, its state and commands
 * @returns {Markup} The lane heading with its target, policies, and controls
 */
export function MergeHead(props) {
  const { lane, project, paused, landing, blocked, approvals, run } = props;
  const owner = lane.landingLock?.owner;
  const updating = owner ? `Landing · ${owner}` : 'Landing';
  const status = landing ? updating : 'Active';
  const tone = landing ? 'info' : 'ok';
  const grant = ['standing', 'automatic'].includes(lane.approvalMode);
  const policies = rules(lane, grant);
  return html`<div class="merge-toolbar merge-head">
    <div class="merge-heading">
      <div class="row merge-name">
        <h2 class="job-line">
          <${ProjectLink} project=${project} fallback=${lane.name} /> →
          <${TruncatedText} text=${lane.base}><span>${lane.base}</span><//>
        </h2>
        <${Badge}
          tone=${paused ? 'warn' : tone}
          detail=${blocked ? 'Needs owner reconciliation' : lane.pauseReason}
          >${paused ? 'Paused' : status}<//
        >
      </div>
      ${!approvals && html`<div class="row control-row merge-heading-actions" data-size="small"><${Controls} ...${{ lane, run, paused, blocked }} /></div>`}
    </div>
    ${grant ? html`<${GrantControls} lane=${lane} reload=${props.reload} rules=${policies} blocked=${blocked} />` : policies}
    ${
      !approvals &&
      lane.automatic !== undefined &&
      laneRights(lane).manages &&
      html`<div class="row control-row merge-controls" data-size="small">
        <${Automatic} ...${{ lane, run }} />
      </div>`
    }
  </div>`;
}

/**
 * @param {any} lane - Current grant and required checks
 * @param {boolean} grant - Whether the lane uses grant-based approval
 * @returns {Markup} The lane's approval and branch protection badges
 */
function rules(lane, grant) {
  return html`<div class="row merge-rules">
    ${!grant && html`<${Badge} plain detail="An owner must approve each candidate before landing.">Per-entry approval<//>`}
    <${Badge}
      plain
      detail=${lane.requireSignature ? 'Unsigned candidates cannot land.' : undefined}
      >${lane.requireSignature ? 'Signature required' : 'Signature optional'}<//
    >
    <${Badge}
      plain
      detail=${lane.checks.map((/** @type {string[]} */ c) => c.join(' ')).join(', ')}
      >${lane.checks.length ? plural(lane.checks.length, 'local check') : 'No local checks run'}<//
    >
  </div>`;
}
