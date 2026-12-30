import { useState } from 'preact/hooks';

import { bulkQuantity } from '../../components/bulk-confirmation.mjs';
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

/** Giving a grant is an owner's: it lands without asking.
 * @param {{lane:any,active:boolean,waiting:number,grant:(includeWaiting:boolean)=>Promise<void>}} props - Saved policy and grant action
 * @returns {Markup} Approval actions, or nothing when there are none to use */
function GrantActions({ lane, active, waiting, grant }) {
  const automatic = lane.approvalMode === 'automatic';
  const hours = lane.approvalHours;
  const canApprove = !active || !automatic;
  if (!isAdmin() || (!canApprove && waiting === 0)) {
    return null;
  }
  let label = `Approve for ${hours} h`;
  if (automatic) {
    label = 'Enable automatic landing';
  } else if (active) {
    label = `Renew for ${hours} h`;
  }
  return html`<div
    class="row control-row merge-grant-actions"
    data-size="small"
  >
    ${canApprove && html`<${ActionButton} onClick=${() => grant(false)}>${label}<//>`}
    ${waiting > 0 && html`<${ActionButton} onClick=${() => grant(true)}>Include waiting work (${waiting})<//>`}
  </div>`;
}

/** The grant as it stands, and the way to end it.
 * @param {{lane:any,active:boolean,revokes:boolean,revoke:()=>Promise<void>}} props - Saved grant and whether the viewer may revoke it
 * @returns {Markup} The line that heads the lane's approval */
function GrantState({ lane, active, revokes, revoke }) {
  const automatic = lane.approvalMode === 'automatic';
  const kind = automatic ? 'Automatic landing' : 'Standing approval';
  return html`<div class="row">
    <${Badge} tone=${active ? 'ok' : 'info'}
      >${kind} · ${active ? 'On' : 'Off'}<//
    >
    ${active && html`<span>Approved by <${UserLink} actor=${lane.grant.actor} via="web" /> ${automatic ? 'until revoked' : `until ${dateTime.format(lane.grant.until)}`}${revokes && html` <${ActionButton} class="ghost small" label=${`Revoke ${kind.toLowerCase()}`} onClick=${revoke}>Revoke<//>`}</span>`}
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
  const now = Date.now();
  const active = lane.grant?.until > now;
  const entries = /** @type {any[]} */ (lane.entries);
  const waiting = entries.filter(e => e.grantReview === 'waiting');
  const obstacle = blocker(lane, active, blocked);
  const revokes = !locked && active && laneRights(lane).runs;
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
    <${GrantState} ...${{ lane, active, revokes, revoke }} />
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
    ${!locked && html`<${GrantActions} ...${{ lane, active, grant }} waiting=${waiting.length} />`}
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
      title: 'Approve waiting landings?',
      bulk: {
        description:
          'With your passkey, approve the tested changes for landing on their target branches.',
        items: pending.map(({ lane, entry }) => ({
          title: mergeEntryName(entry),
          detail: html`<span>${lane.name} → ${lane.base}</span>
            <${LandingChange}
              change=${entry.change}
              commits=${entry.commits}
            />`,
        })),
      },
      confirmLabel: `Approve ${bulkQuantity(pending.length, 'landing')}`,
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
