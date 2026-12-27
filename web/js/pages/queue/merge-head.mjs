import { useState } from 'preact/hooks';

import { ProjectLink } from '../../components/project-link.mjs';
import { RowAction } from '../../components/row-actions.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import { TruncatedText } from '../../components/truncated-text.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin, pageAllowed } from '../../lib/rights.mjs';
import { href } from '../../lib/router.mjs';
import { toastError } from '../../lib/toast.mjs';
import { iconLink, laneRights } from './merge-actions.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @typedef {(action:string,items?:any[],extra?:object)=>Promise<void>} Run */

/** Whether reviewed work joins by itself. Only one branch of a project has it.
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
 * @param {{lane:any,run:Run}} props - Queue with standing approvals
 * @returns {Markup} The standing approval control when that approval mode is
 * active
 */
const Grants = ({ lane, run }) =>
  lane.approvalMode === 'standing' &&
  html`${
    // A standing approval lands without asking: an owner's.
    isAdmin() &&
    html`<${RowAction}
      labelled
      icon="check"
      label=${`Approve for ${lane.approvalHours} h`}
      text=${`Approve for ${lane.approvalHours} h`}
      title=${`Approve automatic landing for work reviewed in the next ${lane.approvalHours} h`}
      onClick=${() => run('grant', undefined, { hours: lane.approvalHours })}
    />`
  }${
    laneRights(lane).runs &&
    html`<${RowAction}
      labelled
      icon="cancel"
      label="Revoke"
      title="Revoke"
      onClick=${() => run('revoke')}
    />`
  }`;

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
 * @param {{lane:any,project:any,paused:boolean,landing:boolean,blocked:boolean,approvals:boolean,run:Run}} props - Branch, its state and commands
 * @returns {Markup} The lane heading with its target, policies, and controls
 */
export function MergeHead(props) {
  const { lane, project, paused, landing, blocked, approvals, run } = props;
  const owner = lane.landingLock?.owner;
  const updating = owner ? `Landing · ${owner}` : 'Landing';
  const status = landing ? updating : 'Active';
  const tone = landing ? 'info' : 'ok';
  return html`<div class="merge-toolbar merge-head">
    <div class="merge-name">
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
    ${!approvals && lane.automatic !== undefined && laneRights(lane).manages && html`<${Automatic} ...${{ lane, run }} />`}
    <div class="merge-controls control-row" data-size="small">
      ${approvals ? html`<${Grants} ...${{ lane, run }} />` : html`<${Controls} ...${{ lane, run, paused, blocked }} />`}
    </div>
    <div class="merge-rules">${rules(lane)}</div>
  </div>`;
}

/**
 * @param {any} lane - Current grant and required checks
 * @returns {Markup} The lane's approval and branch protection badges
 */
function rules(lane) {
  const grant = lane.grant?.until > Date.now();
  return html`
    ${grant ? html`<${Badge} tone="ok" title=${new Date(lane.grant.until).toLocaleString()}>Approved by <${UserLink} actor=${lane.grant.actor} via="web" /><//>` : html`<${Badge} plain detail="An owner must approve each candidate before landing.">Per-entry approval<//>`}
    <${Badge}
      plain
      detail=${lane.requireSignature ? 'Unsigned candidates cannot land.' : undefined}
      >${lane.requireSignature ? 'Signature required' : 'Signature optional'}<//
    >
    <${Badge}
      plain
      detail=${lane.checks.map((/** @type {string[]} */ c) => c.join(' ')).join(', ')}
      >${plural(lane.checks.length, 'check')}<//
    >
  `;
}
