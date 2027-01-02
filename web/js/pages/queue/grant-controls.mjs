import { useState } from 'preact/hooks';

import { bulkQuantity } from '../../components/bulk-confirmation.mjs';
import { ActionButton } from '../../components/buttons/action-button.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { LandingChange } from '../../components/landing-change.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { api } from '../../lib/api.mjs';
import { plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { lastMissingGrantCheck } from '../../lib/merge-reasons.mjs';
import { isAdmin, may } from '../../lib/rights.mjs';
import { activateGrant, checkPolicy, grantDateTime } from './grant-dialog.mjs';
import { GrantNote } from './grant-note.mjs';
import { GrantOff } from './grant-off.mjs';
import { laneRights } from './merge-actions.mjs';
import { mergeEntryName } from './merge-entry-name.mjs';

/** @import {Markup} from '../../types.d.ts' */
/** @import { BulkResult } from '../../components/bulk-results.mjs' */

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

/** @param {any} lane - Saved policy
 * @param {boolean} active - Whether a grant is in force
 * @param {number} [now] - Time used to estimate the new end of the window
 * @returns {string} What giving or renewing the grant is called */
function grantLabel(lane, active, now = Date.now()) {
  if (lane.approvalMode === 'automatic') {
    return 'Enable automatic landing';
  }
  if (active) {
    const until = grantDateTime.format(now + lane.approvalHours * 3600000);
    return `Renew until ${until}`;
  }
  return `Approve for ${lane.approvalHours} h`;
}

/** How the reason of work that waits for checks begins. */
const CHECK_WAITS = [
  'The standing approval waits for the required checks of ',
  "The orchestrator's approval waits for the required checks of ",
  'Waiting for successful GitHub checks',
];

/** @param {any[]} live - Work that waits or lands
 * @returns {{title:string,text:string,tab:string} | undefined} The wait for checks */
function checkWait(live) {
  const waiting = live.find(e =>
    CHECK_WAITS.some(start => e.reason?.startsWith(start))
  );
  if (waiting) {
    return {
      tab: waiting.category,
      title: 'Waiting for GitHub checks',
      text: 'Check that the required workflows run on the candidate branch and pass.',
    };
  }
}

/** @param {any} lane - Current queue and observed landing results
 * @param {boolean} active - Whether the approval window is open
 * @param {boolean} blocked - Whether a previous push needs reconciliation
 * @returns {{title:string,text?:string,tone?:'warn',tab?:string} | undefined} Action needed to clear a known obstacle, and the tab with the entries it is about */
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
  const checked = live.find(candidateCheck);
  if (checked) {
    return {
      tab: checked.category,
      tone: 'warn',
      title: 'No required GitHub checks at the last check',
      text: 'Add a required status check in GitHub branch protection or a ruleset. This candidate still needs individual approval.',
    };
  }
  if (!active && lane.orchestratorApproves) {
    return (
      checkWait(live) ?? {
        title: 'The orchestrator may approve',
        text: 'Reviewed work lands once GitHub’s required checks pass.',
      }
    );
  }
  // Why a grant is off says `GrantOff`.
  if (!active) {
    return;
  }
  const waitingForChecks = checkWait(live);
  const individual = live.find(
    e =>
      !e.approved &&
      ((e.unproven && e.unproven === e.candidate) ||
        (e.grantReason &&
          (e.grantReview === 'covered' ||
            (e.grantReview === 'waiting' && !waitingForChecks))))
  );
  if (individual) {
    return {
      tab: individual.category,
      tone: 'warn',
      title: 'Some work needs individual approval',
      text: 'Open the entry to see why and approve its candidate when ready.',
    };
  }
  return waitingForChecks;
}

/** Gives the grant, or renews the one in force.
 * @param {{lane:any,active:boolean,now:number,grant:(includeWaiting:boolean)=>Promise<void>}} props - Saved policy and how to save it
 * @returns {Markup} The button, the card's primary one while the grant is off */
function Approve({ lane, active, now, grant }) {
  return html`<${ActionButton}
    opensDialog
    class=${`small wrap-label${active ? '' : ' primary'}`}
    onClick=${() => grant(false)}
    ><${Icon} name="git-merge" />${grantLabel(lane, active, now)}<//
  >`;
}

/** What the signed-in person may do with the grant. Giving one is an owner's:
 * it lands without asking. Turning it on heads the same row as the rest.
 * @param {{lane:any,active:boolean,now:number,waiting:number,grant:(includeWaiting:boolean)=>Promise<void>,revoke:(()=>Promise<void>)|undefined,more?:Markup,controls?:Markup}} props - Saved policy and queue actions
 * @returns {Markup} Approval, revocation and queue controls
 */
function GrantActions({
  lane,
  active,
  now,
  waiting,
  grant,
  revoke,
  more,
  controls,
}) {
  const automatic = lane.approvalMode === 'automatic';
  const kind = automatic ? 'Automatic landing' : 'Standing approval';
  // An automatic grant has no window to renew.
  const approves = isAdmin() && (!active || !automatic);
  const includes = isAdmin() && waiting > 0;
  const canChange = approves || includes || more;
  if (!canChange && !revoke && !controls) {
    return null;
  }
  return html`<div class="merge-header-actions">
    ${
      canChange &&
      html`<div class="row control-row" data-size="small">
        ${approves && html`<${Approve} ...${{ lane, active, now, grant }} />`}
        ${includes && html`<${ActionButton} opensDialog class="small" onClick=${() => grant(true)}><${Icon} name="git-merge" />Include waiting work (${waiting})<//>`}
        ${more}
      </div>`
    }
    ${
      revoke &&
      html`<div class="row control-row" data-size="small">
        <${ActionButton}
          class="small ghost danger"
          label=${`Revoke ${kind.toLowerCase()}`}
          onClick=${revoke}
          ><${Icon} name="close" />Revoke<//
        >
      </div>`
    }
    ${controls}
  </div>`;
}

/** The grant as it stands.
 * @param {{lane:any,active:boolean}} props - Saved grant and whether it is active
 * @returns {Markup} The line that heads the lane's approval
 */
function GrantState({ lane, active }) {
  const automatic = lane.approvalMode === 'automatic';
  const kind = automatic ? 'Automatic landing' : 'Standing approval';
  return html`<div class="row merge-approval">
    <${Badge} tone=${active ? 'ok' : 'info'}
      >${kind} · ${active ? 'On' : 'Off'}<//
    >
    ${active && html`<span class="muted">Approved by <${UserLink} actor=${lane.grant.actor} via="web" />, ${automatic ? 'until revoked' : `until ${grantDateTime.format(lane.grant.until)}`}.</span>`}
  </div>`;
}

/** @param {{lane:any,active:boolean,included:number | undefined,obstacle:ReturnType<typeof blocker>,onShow?:(tab:string)=>void}} props - What was just
 * included, what stands in the way, and how to open the entries it is about
 * @returns {Markup} The notes under the grant */
function GrantNotes({ lane, active, included, obstacle, onShow }) {
  const tab = obstacle?.tab;
  return html`${
    active &&
    included !== undefined &&
    html`<${GrantNote}
      tone="ok"
      role="status"
      title=${included ? 'Waiting work included' : 'Grant saved'}
    >
      ${`${included ? `The grant now includes ${plural(included, 'additional review')}.` : 'No additional waiting reviews were selected.'} ${checkPolicy(lane)}`}
    <//>`
  }
  ${
    obstacle &&
    html`<${GrantNote} tone=${obstacle.tone} title=${obstacle.title}>
      ${obstacle.text}
      ${onShow && tab && html`<button type="button" class="merge-jump" onClick=${() => onShow(tab)}>Show ${tab.toLowerCase()} entries</button>`}
    <//>`
  }`;
}

/** @param {{lane:any,reload:()=>Promise<void>,more?:Markup,rules?:Markup,controls?:Markup,blocked?:boolean,locked?:boolean,onShow?:(tab:string)=>void}} props - A saved
 * project branch, its rules and actions,
 * whether only its state shows, and how to open the tab of the entries a note
 * is about
 * @returns {Markup} Current authorization, separate from the editable draft */
export function GrantControls({
  lane,
  reload,
  more,
  rules,
  controls,
  blocked = false,
  locked = false,
  onShow,
}) {
  const [included, setIncluded] = useState(
    /** @type {number|undefined} */ (undefined)
  );
  const now = Date.now();
  const active = lane.grant?.until > now;
  const entries = /** @type {any[]} */ (lane.entries);
  const waiting = entries.filter(e => e.grantReview === 'waiting').length;
  const obstacle = blocker(lane, active, blocked);
  const revokes = !locked && active && laneRights(lane).runs;
  /** @param {boolean} includeWaiting - Confirm inclusion of earlier reviews */
  async function grant(includeWaiting) {
    const saved = await activateGrant(lane, includeWaiting, reload);
    if (saved !== undefined) {
      setIncluded(includeWaiting ? saved : undefined);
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
    setIncluded(undefined);
    await reload();
  }
  return html`<div class="merge-grant small">
    <${GrantState} ...${{ lane, active }} />
    ${rules}
    ${
      !active &&
      html`<${GrantOff}
        ...${{ lane }}
        dateTime=${grantDateTime}
        mayTurnOn=${!locked && isAdmin()}
      />`
    }
    <${GrantNotes} ...${{ lane, active, included, obstacle, onShow }} />
    ${
      !locked &&
      html`<${GrantActions}
        ...${{ lane, active, now, waiting, grant, more, controls }}
        revoke=${revokes ? revoke : undefined}
      />`
    }
  </div>`;
}

/** @param {any[]} lanes - Visible queues
 * @returns {{lane:any,entry:any}[]} Decisions the person may answer together */
export function waitingDecisions(lanes) {
  // Answering requests together takes steering besides the right to land.
  const steered = lanes.filter(({ project, name }) =>
    may('steer', { id: project, name })
  );
  return steered.flatMap(lane =>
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
}

/** @param {ReturnType<typeof waitingDecisions>} pending - Confirmed queue entries
 * @param {{decided:string[],skipped:{id:string,reason:string}[]}} result - Outcome by request reference
 * @returns {BulkResult[]} Landing outcomes with their original job links */
function landingResults(pending, result) {
  const reasons = new Map(result.skipped.map(item => [item.id, item.reason]));
  const approved = new Set(result.decided);
  return pending
    .filter(
      ({ entry }) =>
        approved.has(entry.decisionRef) || reasons.has(entry.decisionRef)
    )
    .map(({ lane, entry }) => ({
      ref: entry.decisionRef,
      icon: 'git-merge',
      job: entry.id,
      title: entry.title || `${lane.name} → ${lane.base}`,
      reason: reasons.get(entry.decisionRef),
    }));
}

/** @param {{lanes:any[],reload:()=>Promise<void>,inline?:boolean,report:(results:BulkResult[])=>void}} props - Visible queues, and whether it shares another action row
 * @returns {Markup} One confirmation for the listed decision references only */
export function ApproveWaiting({ lanes, reload, inline, report }) {
  const pending = waitingDecisions(lanes);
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
      confirmLabel: html`<${Icon} name="git-merge" />Approve
        ${bulkQuantity(pending.length, 'landing')}`,
    });
    if (!ok) {
      return;
    }
    const result = await api.post('/approvals/bulk-decide', {
      action: 'land',
      ids: pending.map(({ entry }) => entry.decisionRef),
    });
    report(landingResults(pending, result));
    await reload();
  }
  const label = `Approve all waiting landings (${pending.length})`;
  return inline
    ? html`<${ActionButton} class="small ghost" onClick=${approve}
        ><${Icon} name="git-merge" />${label}<//
      >`
    : html`<div class="row control-row">
        <${ActionButton} onClick=${approve}
          ><${Icon} name="git-merge" />${label}<//
        >
      </div>`;
}
