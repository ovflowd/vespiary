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
import { signIn } from '../../lib/session.mjs';
import { toast } from '../../lib/toast.mjs';
import { mergeEntryName } from './merge-entry-name.mjs';

/** @import {Markup} from '../../types.d.ts' */

const dateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

/** @param {any} lane - Saved branch policy
 * @param {boolean} active - Whether the window is open
 * @returns {string} What the owner is authorizing */
function confirmationTitle(lane, active) {
  const target = `${lane.name} → ${lane.base}`;
  if (lane.approvalMode === 'automatic') {
    return active
      ? `Include waiting work for ${target}?`
      : `Enable automatic landing for ${target} until revoked?`;
  }
  return `${active ? 'Renew' : 'Start'} standing approval for ${target} for ${plural(lane.approvalHours, 'hour')}?`;
}

/** @param {any} lane - Saved policy
 * @returns {string} The checks that apply to landing under the grant */
function checkPolicy(lane) {
  const github =
    'Required GitHub checks must pass. GitHub must require at least one status check.';
  if (!lane.checks.length) {
    return github;
  }
  if (lane.pauseOnRedBase || lane.allowBaselineFailures === false) {
    return `${github} Local checks must pass.`;
  }
  if (lane.allowBaselineFailures === true) {
    return `${github} Local checks must pass or match existing failures on the target branch.`;
  }
  return `${github} Local checks follow the saved queue policy.`;
}

/** @param {any} lane - Saved policy
 * @param {any[]} reviews - All waiting reviews in the replacement scope
 * @param {{includeWaiting:boolean,active:boolean,covered:number}} options - What the replacement grant includes
 * @returns {Promise<boolean>} Whether a new grant was confirmed and stored */
async function activate(lane, reviews, { includeWaiting, active, covered }) {
  const automatic = lane.approvalMode === 'automatic';
  const scope = includeWaiting ? lane.waitingScope : lane.scope;
  const ok = await confirmAction({
    title: confirmationTitle(lane, active),
    body: html`<div class="stack">
      ${!automatic && html`<p>The approval window starts when the grant is saved.</p>`}
      <p>
        Eligible changes reviewed after the grant is saved can land under this
        grant. ${checkPolicy(lane)}
        ${lane.requiredChecks?.length ? `Additional required GitHub checks: ${lane.requiredChecks.join(', ')}.` : ''}
      </p>
      ${lane.checks.map((/** @type {string[]} */ c) => html`<code>${c.join(' ')}</code>`)}
      ${
        includeWaiting
          ? html`<strong>Include these waiting reviews</strong>
              <ul>
                ${reviews.map(e => html`<li>${mergeEntryName(e)} · <code>${e.head?.slice(0, 12)}</code></li>`)}
              </ul>`
          : covered > 0 &&
            html`<p>
              The ${plural(covered, 'waiting review')} covered by the current
              grant will need individual approval after renewal.
            </p>`
      }
    </div>`,
    confirmLabel: 'Confirm with passkey',
    danger: automatic || lane.requiredChecks?.length === 0,
  });
  if (!ok) {
    return false;
  }
  await signIn();
  await api.post('/merge-queue', {
    id: lane.project,
    base: lane.base,
    action: 'grant',
    scope,
    includeWaiting,
    hours: automatic ? undefined : lane.approvalHours,
  });
  return true;
}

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
      text: 'Enable the grant with an owner passkey, or approve landings individually.',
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

/** @param {{automatic:boolean,active:boolean,hours:number,waiting:number,grant:(includeWaiting:boolean)=>Promise<void>,revoke:()=>Promise<void>}} props - Available grant actions
 * @returns {Markup} Approval actions followed by the revoke control */
function GrantActions({ automatic, active, hours, waiting, grant, revoke }) {
  let label = `Approve for ${hours} h`;
  if (automatic) {
    label = 'Enable automatic landing';
  } else if (active) {
    label = `Renew for ${hours} h`;
  }
  const canApprove = !active || !automatic;
  return html`<div class="row merge-grant-actions">
    ${
      (canApprove || waiting > 0) &&
      html`<div class="row control-row" data-size="small">
        ${canApprove && html`<${ActionButton} onClick=${() => grant(false)}>${label}<//>`}
        ${waiting > 0 && html`<${ActionButton} onClick=${() => grant(true)}>Include waiting work (${waiting})<//>`}
      </div>`
    }
    ${active && html`<div class="row control-row" data-size="small"><${ActionButton} class="danger" onClick=${revoke}>Revoke<//></div>`}
  </div>`;
}

/** @param {{lane:any,reload:()=>Promise<void>,rules?:Markup,blocked?:boolean}} props - A saved project branch and its rule badges
 * @returns {Markup} Current authorization, separate from the editable draft */
export function GrantControls({ lane, reload, rules, blocked = false }) {
  const [included, setIncluded] = useState(0);
  const automatic = lane.approvalMode === 'automatic';
  const now = Date.now();
  const active = lane.grant?.until > now;
  const entries = /** @type {any[]} */ (lane.entries);
  const waiting = entries.filter(e => e.grantReview === 'waiting');
  const reviews = entries.filter(
    e => e.grantReview === 'waiting' || e.grantReview === 'covered'
  );
  const covered = reviews.length - waiting.length;
  const obstacle = blocker(lane, active, blocked);
  /** @param {boolean} includeWaiting - Confirm inclusion of earlier reviews */
  async function grant(includeWaiting) {
    const saved = await activate(lane, reviews, {
      includeWaiting,
      active,
      covered,
    });
    if (saved) {
      setIncluded(includeWaiting ? waiting.length : 0);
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
    <${GrantActions}
      ...${{ automatic, active, grant, revoke }}
      hours=${lane.approvalHours}
      waiting=${waiting.length}
    />
  </div>`;
}

/** @param {{lanes:any[],reload:()=>Promise<void>}} props - Visible queues
 * @returns {Markup} One confirmation for the listed decision references only */
export function ApproveWaiting({ lanes, reload }) {
  const pending = lanes.flatMap(lane =>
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
      title: `Approve all ${pending.length} waiting landings?`,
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
    await signIn();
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
