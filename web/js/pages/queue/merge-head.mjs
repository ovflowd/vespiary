import { useState } from 'preact/hooks';

import { Icon } from '../../components/icons.mjs';
import { ProjectLink } from '../../components/project-link.mjs';
import { RowAction } from '../../components/row-actions.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import { TruncatedText } from '../../components/truncated-text.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { pageAllowed } from '../../lib/rights.mjs';
import { href } from '../../lib/router.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { GrantControls } from './grant-controls.mjs';
import { iconLink, laneRights } from './merge-actions.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @typedef {(action:string,items?:any[],extra?:object)=>Promise<void>} Run */

/** Whether reviewed work joins this branch's queue by itself: a button beside
 * the queue's others, pressed while it does.
 * @param {{lane:any,run:Run}} props - Queue and its commands
 * @returns {Markup} The toggle for queueing reviewed work automatically
 */
function Automatic({ lane, run }) {
  const [busy, setBusy] = useState(false);
  const on = Boolean(lane.automatic);
  /** Changes it once, however often someone clicks meanwhile. */
  const toggle = async () => {
    if (busy) {
      return;
    }
    setBusy(true);
    try {
      await run(on ? 'manual' : 'automatic');
      // An icon alone does not say what just changed.
      toast(
        on
          ? 'Reviewed work no longer joins this queue by itself'
          : 'Reviewed work now joins this queue by itself',
        'ok'
      );
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };
  return html`<${Tooltip}
    content=${
      on
        ? 'Queue reviewed work is on: work joins once its review approves it'
        : 'Queue reviewed work is off: add work yourself'
    }
    toggleOnClick=${false}
    ><button
      type="button"
      class="small icon ghost merge-automatic"
      aria-label="Queue reviewed work"
      aria-pressed=${String(on)}
      aria-busy=${busy ? 'true' : undefined}
      onClick=${toggle}
    >
      <${Icon} name="queue" /></button
  ><//>`;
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

/** @param {any} lane - Queue
 * @returns {boolean} Whether a grant approves its landings */
export const hasGrant = lane =>
  ['standing', 'automatic'].includes(lane.approvalMode);

/**
 * @param {{more?:Markup,lane:any,project:any,paused:boolean,landing:boolean,blocked:boolean,approvals:boolean,reload:()=>Promise<void>,run:Run,show:(tab:string)=>void}} props - Branch, its state and commands
 * @returns {Markup} The lane heading with its target, policies, and controls
 */
export function MergeHead(props) {
  const { lane, project, paused, landing, blocked, approvals, run } = props;
  const owner = lane.landingLock?.owner;
  const updating = owner ? `Landing · ${owner}` : 'Landing';
  const status = landing ? updating : 'Active';
  const tone = landing ? 'info' : 'ok';
  const grant = hasGrant(lane);
  const enrolls =
    !approvals && lane.automatic !== undefined && laneRights(lane).manages;
  const controls =
    !approvals &&
    html`<div class="row control-row merge-heading-actions" data-size="small">
      ${enrolls && html`<${Automatic} ...${{ lane, run }} />`}
      <${Controls} ...${{ lane, run, paused, blocked }} />
    </div>`;
  const policies = rules(lane, grant);
  return html`<div class="merge-toolbar merge-head">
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
    ${!approvals && frontOf(lane)}
    ${
      grant
        ? html`<${GrantControls}
            lane=${lane}
            reload=${props.reload}
            more=${props.more}
            rules=${policies}
            controls=${controls}
            blocked=${blocked}
            onShow=${approvals ? undefined : props.show}
          />`
        : html`${policies}${controls}`
    }
  </div>`;
}

/** @param {any} lane - Branch
 * @returns {string} How many checks its landings have to pass */
function checkCount(lane) {
  const local = lane.checks.length;
  const required = lane.requiredChecks?.length ?? 0;
  if (required && local) {
    return `${local} local, ${plural(required, 'GitHub check')}`;
  }
  return local ? plural(local, 'local check') : 'No local checks run';
}

/** @param {any} lane - Branch
 * @returns {string} Which checks those are */
function checkList(lane) {
  const local = lane.checks
    .map((/** @type {string[]} */ c) => c.join(' '))
    .join(', ');
  const required = (lane.requiredChecks ?? []).join(', ');
  return [local, required && `Required on GitHub: ${required}`]
    .filter(Boolean)
    .join('. ');
}

/** What holds for every landing of this branch, as one quiet line.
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
      focusable=${Boolean(lane.checks.length)}
      detail=${lane.checks.length ? checkList(lane) : undefined}
      >${checkCount(lane)}<//
    >
    ${!lane.checks.length && lane.requiredChecks?.length > 0 && html`<${Badge} plain detail=${lane.requiredChecks.join(', ')}>${plural(lane.requiredChecks.length, 'GitHub check')}<//>`}
    ${lane.automatic === false && html`<${Badge} plain detail="Reviewed work does not join this queue by itself.">Work added by hand<//>`}
  </div>`;
}

/** @param {any} lane - Current queue
 * @returns {Markup} Work holding this branch */
function frontOf(lane) {
  if (!lane.front) {
    return null;
  }
  const { id, text } = lane.front;
  const entry = lane.entries.find((/** @type {any} */ e) => e.id === id);
  return html`<div class="small">
    <strong>First in line</strong> · ${entry?.title ?? id} · ${text}
  </div>`;
}
