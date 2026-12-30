import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { LandingChange } from '../../components/landing-change.mjs';
import { Notice } from '../../components/notice.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { api } from '../../lib/api.mjs';
import { plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { lastMissingGrantCheck } from '../../lib/merge-reasons.mjs';
import { isAdmin, may } from '../../lib/rights.mjs';
import { toast } from '../../lib/toast.mjs';
import { activateGrant, checkPolicy } from './grant-dialog.mjs';
import { laneRights } from './merge-actions.mjs';
import { mergeEntryName } from './merge-entry-name.mjs';

/** @import {Markup} from '../../types.d.ts' */

const dateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

/** @param {any} entry - Candidate and its saved check result
 * @returns {string|undefined} The result behind a pending individual approval */
function candidateCheck(entry) {
  if (
    entry.state === 'needs decision' &&
    !entry.approved &&
    entry.unproven &&
    entry.unproven === entry.candidate
  ) {
    return lastMissingGrantCheck(entry.reason);
  }
}

/** @param {any} lane - Current queue and observed landing results
 * @param {boolean} active - Whether the approval window is open
 * @param {boolean} blocked - Whether a previous push needs reconciliation
 * @returns {{title:string,text:string,tone?:'warn'} | undefined} Action needed to clear a known obstacle */
function blocker(lane, active, blocked) {
  if (blocked || lane.paused) {
    return {
      tone: 'warn',
      title: 'Queue paused',
      text: blocked
        ? 'Verify and reconcile the previous push before landing more work.'
        : 'Resume the queue when it is ready to land work.',
    };
  }
  const live = /** @type {any[]} */ (lane.entries).filter(
    e => e.category === 'Waiting' || e.category === 'Landing'
  );
  const lastCheck = live.map(candidateCheck).find(Boolean);
  if (lastCheck) {
    return {
      tone: 'warn',
      title: 'Last candidate check result',
      text: `${lastCheck} This candidate still needs individual approval.`,
    };
  }
  if (!active) {
    return {
      tone: 'warn',
      title: lane.grant ? 'Approval window expired' : 'Landing grant is off',
      text: isAdmin()
        ? 'Enable the grant with an owner passkey, or approve landings individually.'
        : 'Changes need individual approval until an owner enables the grant with a passkey.',
    };
  }
  const waitingForChecks = live.some(
    e =>
      e.reason?.startsWith(
        'The standing approval waits for the required checks of '
      ) || e.reason?.startsWith('Waiting for successful GitHub checks')
  );
  if (
    live.some(
      e =>
        !e.approved &&
        ((e.unproven && e.unproven === e.candidate) ||
          (e.grantReason &&
            (e.grantReview === 'covered' ||
              (e.grantReview === 'waiting' && !waitingForChecks))))
    )
  ) {
    return {
      tone: 'warn',
      title: 'Some work needs individual approval',
      text: 'Review the reason on each waiting entry and approve its candidate when ready.',
    };
  }
  if (waitingForChecks) {
    return {
      title: 'Waiting for GitHub checks',
      text: 'Check that the required workflows run on the candidate branch and pass.',
    };
  }
}

/** What the viewer may do about the grant. It lands without asking, so giving
 * one is an owner's.
 * @param {{lane:any,active:boolean,waiting:number,grant:(includeWaiting:boolean)=>Promise<void>,revoke:()=>Promise<void>}} props - Saved policy and grant actions
 * @returns {Markup} Approval actions followed by the revoke control, or
 * nothing for who may use none */
function GrantActions({ lane, active, waiting, grant, revoke }) {
  const automatic = lane.approvalMode === 'automatic';
  const hours = lane.approvalHours;
  const gives = isAdmin();
  const revokes = active && laneRights(lane).runs;
  if (!gives && !revokes) {
    return null;
  }
  let label = `Approve for ${hours} h`;
  if (automatic) {
    label = 'Enable automatic landing';
  } else if (active) {
    label = `Renew for ${hours} h`;
  }
  const canApprove = gives && (!active || !automatic);
  const canInclude = gives && waiting > 0;
  return html`<div class="row merge-grant-actions">
    ${
      (canApprove || canInclude) &&
      html`<div class="row control-row" data-size="small">
        ${canApprove && html`<${ActionButton} onClick=${() => grant(false)}>${label}<//>`}
        ${canInclude && html`<${ActionButton} onClick=${() => grant(true)}>Include waiting work (${waiting})<//>`}
      </div>`
    }
    ${revokes && html`<div class="row control-row" data-size="small"><${ActionButton} class="danger" onClick=${revoke}>Revoke<//></div>`}
  </div>`;
}

/** @param {{lane:any,reload:()=>Promise<void>,rules?:Markup,blocked?:boolean,locked?:boolean}} props - A saved
 * project branch, its rule badges, and whether only its state shows
 * @returns {Markup} Current authorization, separate from the editable draft */
export function GrantControls({
  lane,
  reload,
  rules,
  blocked = false,
  locked = false,
}) {
  const [included, setIncluded] = useState(0);
  const automatic = lane.approvalMode === 'automatic';
  const now = Date.now();
  const active = lane.grant?.until > now;
  const entries = /** @type {any[]} */ (lane.entries);
  const waiting = entries.filter(e => e.grantReview === 'waiting');
  const obstacle = blocker(lane, active, blocked);
  /** @param {boolean} includeWaiting - Confirm inclusion of earlier reviews */
  async function grant(includeWaiting) {
    const saved = await activateGrant(lane, includeWaiting, reload);
    if (saved) {
      setIncluded(waiting.filter(e => saved.has(e.id)).length);
      await reload();
    }
  }
  /** Stop future landings under this grant. */
  async function revoke() {
    await api.post('/merge-queue', {
      id: lane.project,
      base: lane.base,
      action: 'revoke',
    });
    setIncluded(0);
    await reload();
  }
  return html`<div class="merge-grant small">
    <div class="row">
      <${Badge} tone=${active ? 'ok' : 'info'}
        >${automatic ? 'Automatic landing' : 'Standing approval'} ·
        ${active ? 'On' : 'Off'}<//
      >
      ${active && html`<span>Approved by <${UserLink} actor=${lane.grant.actor} via="web" /> ${automatic ? 'until revoked' : `until ${dateTime.format(lane.grant.until)}`}</span>`}
    </div>
    ${rules}
    ${lane.requiredChecks?.length > 0 && html`<p class="muted">Additional required GitHub checks: ${lane.requiredChecks.join(', ')}</p>`}
    ${
      active &&
      included > 0 &&
      html`<${Notice} tone="ok" role="status" title="Waiting work included">
        <p>
          The grant now includes ${plural(included, 'additional review')}.
          ${checkPolicy(lane)}
        </p>
      <//>`
    }
    ${obstacle && html`<${Notice} tone=${obstacle.tone} title=${obstacle.title}><p>${obstacle.text}</p><//>`}
    ${!locked && html`<${GrantActions} ...${{ lane, active, grant, revoke }} waiting=${waiting.length} />`}
  </div>`;
}

/** @param {{lanes:any[],reload:()=>Promise<void>}} props - Visible queues
 * @returns {Markup} One confirmation for the listed decision references only */
export function ApproveWaiting({ lanes, reload }) {
  // Answering requests together takes steering besides the right to land.
  const steered = lanes.filter(({ project, name }) =>
    may('steer', { id: project, name })
  );
  const pending = steered.flatMap(lane =>
    /** @type {any[]} */ (lane.entries)
      .filter(
        e =>
          e.state === 'needs decision' &&
          e.decisionRef &&
          !e.landingDenied &&
          !e.approved
      )
      .map(entry => ({ lane, entry }))
  );
  if (!pending.length) {
    return null;
  }
  /** The server rechecks each decision independently. */
  async function approve() {
    const ok = await confirmAction({
      title: `Approve ${plural(pending.length, 'waiting landing')}?`,
      body: html`<div class="stack">
        ${pending.map(
          ({ lane, entry }) =>
            html`<div>
              <strong>${lane.name} → ${lane.base}</strong>
              <p>${mergeEntryName(entry)}</p>
              <${LandingChange}
                change=${entry.change}
                commits=${entry.commits}
              />
            </div>`
        )}
      </div>`,
      confirmLabel: 'Confirm with passkey',
    });
    if (!ok) {
      return;
    }
    const result = await api.post('/approvals/bulk-decide', {
      action: 'land',
      ids: pending.map(({ entry }) => entry.decisionRef),
    });
    toast(
      `${result.decided.length} approved · ${result.skipped.length} skipped. ${result.skipped[0]?.reason ?? ''}`,
      result.skipped.length ? 'danger' : 'ok'
    );
    await reload();
  }
  return html`<div class="row control-row">
    <${ActionButton} onClick=${approve}
      >Approve all waiting landings (${pending.length})<//
    >
  </div>`;
}
