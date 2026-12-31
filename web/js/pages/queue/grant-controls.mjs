import { useState } from 'preact/hooks';

import { ActionMenu } from '../../components/action-menu.mjs';
import { bulkQuantity } from '../../components/bulk-confirmation.mjs';
import { ActionButton } from '../../components/buttons/action-button.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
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

/** @param {any} lane - Saved policy
 * @param {boolean} active - Whether a grant is in force
 * @returns {string} What giving or renewing the grant is called */
function grantLabel(lane, active) {
  if (lane.approvalMode === 'automatic') {
    return 'Enable automatic landing';
  }
  const verb = active ? 'Renew' : 'Approve';
  return `${verb} for ${lane.approvalHours} h`;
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
      title: 'Last candidate check result',
      text: `${candidateCheck(checked)} This candidate still needs individual approval.`,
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
  if (!active) {
    return {
      tone: 'warn',
      title: lane.grant ? 'Approval window expired' : 'Landing grant is off',
      text: isAdmin()
        ? `Choose “${grantLabel(lane, false)}” in the ⋯ menu and confirm with your passkey, or approve landings individually.`
        : 'Changes need individual approval until an owner enables the grant with a passkey.',
    };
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
    };
  }
  return waitingForChecks;
}

/** What the signed-in person may do with the grant, what ends it last. Giving
 * one is an owner's: it lands without asking.
 * @param {{lane:any,active:boolean,waiting:number,grant:(includeWaiting:boolean)=>Promise<void>,revoke:(()=>Promise<void>)|undefined,more?:Markup}} props - Saved policy, its actions and the queue's own
 * @returns {Markup} The menu, or nothing when it would be empty */
function GrantMenu({ lane, active, waiting, grant, revoke, more }) {
  const automatic = lane.approvalMode === 'automatic';
  const kind = automatic ? 'Automatic landing' : 'Standing approval';
  const approves = isAdmin() && (!active || !automatic);
  const includes = isAdmin() && waiting > 0;
  if (!approves && !includes && !revoke && !more) {
    return null;
  }
  return html`<${ActionMenu} label=${`${kind} actions`}>
    ${approves && html`<${ActionButton} class="small ghost" onClick=${() => grant(false)}><${Icon} name=${active ? 'rerun' : 'check'} />${grantLabel(lane, active)}<//>`}
    ${includes && html`<${ActionButton} class="small ghost" onClick=${() => grant(true)}><${Icon} name="plus" />Include waiting work (${waiting})<//>`}
    ${more}
    ${revoke && html`<${ActionButton} class="small ghost danger" label=${`Revoke ${kind.toLowerCase()}`} onClick=${revoke}><${Icon} name="close" />Revoke<//>`}
  <//>`;
}

/** The grant as it stands.
 * @param {{lane:any,active:boolean,menu:Markup}} props - Saved grant and the ways to change or end it
 * @returns {Markup} The line that heads the lane's approval */
function GrantState({ lane, active, menu }) {
  const automatic = lane.approvalMode === 'automatic';
  const kind = automatic ? 'Automatic landing' : 'Standing approval';
  return html`<div class="merge-approval">
    <div class="row">
      <${Badge} tone=${active ? 'ok' : 'info'}
        >${kind} · ${active ? 'On' : 'Off'}<//
      >
      ${active && html`<span class="muted">Approved by <${UserLink} actor=${lane.grant.actor} via="web" />, ${automatic ? 'until revoked' : `until ${dateTime.format(lane.grant.until)}`}</span>`}
    </div>
    ${menu}
  </div>`;
}

/** One line about the grant, inside its box.
 * @param {{title:string,tone?:string,role?:'status',children?:Markup}} props - What happened and what to do
 * @returns {Markup} The line */
const GrantNote = ({ title, tone = 'info', role, children }) =>
  html`<p class="merge-note" data-tone=${tone} role=${role}>
    <${Icon} name=${{ ok: 'check', warn: 'alert' }[tone] ?? 'info'} />
    <span><strong>${title}</strong> ${children}</span>
  </p>`;

/** @param {{lane:any,active:boolean,included:number,obstacle:ReturnType<typeof blocker>,onShow?:(tab:string)=>void}} props - What was just
 * included, what stands in the way, and how to open the entries it is about
 * @returns {Markup} The notes under the grant */
function GrantNotes({ lane, active, included, obstacle, onShow }) {
  const tab = obstacle?.tab;
  return html`${
    active &&
    included > 0 &&
    html`<${GrantNote} tone="ok" role="status" title="Waiting work included">
      The grant now includes ${plural(included, 'additional review')}.
      ${checkPolicy(lane)}
    <//>`
  }
  ${
    obstacle &&
    html`<${GrantNote} tone=${obstacle.tone} title=${obstacle.title}>
      ${obstacle.text ?? (!onShow && 'Review the reason on each waiting entry and approve its candidate when ready.')}
      ${onShow && tab && html`<button type="button" class="merge-jump" onClick=${() => onShow(tab)}>Show ${tab.toLowerCase()} entries</button>`}
    <//>`
  }`;
}

/** @param {{lane:any,reload:()=>Promise<void>,more?:Markup,blocked?:boolean,locked?:boolean,onShow?:(tab:string)=>void}} props - A saved
 * project branch, further actions for its menu,
 * whether only its state shows, and how to open the tab of the entries a note
 * is about
 * @returns {Markup} Current authorization, separate from the editable draft */
export function GrantControls({
  lane,
  reload,
  more,
  blocked = false,
  locked = false,
  onShow,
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
  const menu =
    !locked &&
    html`<${GrantMenu}
      ...${{ lane, active, grant, more }}
      waiting=${waiting.length}
      revoke=${revokes ? revoke : undefined}
    />`;
  return html`<div class="merge-grant small">
    <${Notice} tone="warn" class="merge-landing">
      <${GrantState} ...${{ lane, active, menu }} />
      <${GrantNotes} ...${{ lane, active, included, obstacle, onShow }} />
    <//>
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

/** @param {{lanes:any[],reload:()=>Promise<void>,menuItem?:boolean}} props - Visible queues, and whether this is a menu's entry
 * @returns {Markup} One confirmation for the listed decision references only */
export function ApproveWaiting({ lanes, reload, menuItem }) {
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
  const label = `Approve all waiting landings (${pending.length})`;
  return menuItem
    ? html`<${ActionButton} class="small ghost" onClick=${approve}
        ><${Icon} name="check" />${label}<//
      >`
    : html`<div class="row control-row">
        <${ActionButton} onClick=${approve}>${label}<//>
      </div>`;
}
