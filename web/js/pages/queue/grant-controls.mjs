import { ActionButton } from '../../components/buttons/action-button.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { LandingChange } from '../../components/landing-change.mjs';
import { Notice } from '../../components/notice.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { api } from '../../lib/api.mjs';
import { plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin, may } from '../../lib/rights.mjs';
import { toast } from '../../lib/toast.mjs';
import { laneRights } from './merge-actions.mjs';
import { mergeEntryName } from './merge-entry-name.mjs';

/** @import {Markup} from '../../types.d.ts' */

/** @param {any} lane - Saved queue
 * @returns {string} What proof the owner requires */
function checks(lane) {
  if (!lane.requiredChecks) {
    return 'GitHub must require a check through branch protection or a ruleset.';
  }
  if (!lane.requiredChecks.length) {
    return 'No additional checks. GitHub must still require a check.';
  }
  return `GitHub must require a check. Additional checks · ${lane.requiredChecks.join(', ')}`;
}

/** @param {any} lane - Saved policy
 * @param {any[]} waiting - Earlier reviews
 * @param {boolean} includeWaiting - Cover those reviews too
 * @param {()=>Promise<void>} reload - Refresh queue */
async function activate(lane, waiting, includeWaiting, reload) {
  const automatic = lane.approvalMode === 'automatic';
  const duration = automatic ? 'until revoked' : `for ${lane.approvalHours} h`;
  const ok = await confirmAction({
    title: `Land automatically ${duration} on ${lane.name} → ${lane.base}?`,
    body: html`<div class="stack">
      <p>
        Eligible changes reviewed from now on can land without another prompt.
        ${checks(lane)}
      </p>
      ${lane.checks.map((/** @type {string[]} */ c) => html`<code>${c.join(' ')}</code>`)}
      ${
        includeWaiting &&
        html`<strong>Also include these waiting reviews</strong>
          <ul>
            ${waiting.map(e => html`<li>${mergeEntryName(e)} · <code>${e.head?.slice(0, 12)}</code></li>`)}
          </ul>`
      }
    </div>`,
    confirmLabel: 'Confirm with passkey',
    danger: automatic || lane.requiredChecks?.length === 0,
  });
  if (!ok) {
    return;
  }
  await api.post('/merge-queue', {
    id: lane.project,
    base: lane.base,
    action: 'grant',
    scope: includeWaiting ? lane.waitingScope : lane.scope,
    includeWaiting,
    hours: automatic ? undefined : lane.approvalHours,
  });
  await reload();
}
/** @param {any} lane - Branch awaiting a grant
 * @param {string} duration - Grant lifetime
 * @param {number} count - Earlier reviews
 * @returns {Markup} What the owner can authorize */
function grantPrompt(lane, duration, count) {
  return html`<${Notice}
    tone="warn"
    title=${lane.grant ? 'Approval window expired' : 'An owner must activate this grant'}
  >
    Changes need individual approval until an owner confirms ${lane.name} →
    ${lane.base} with a passkey.
    ${isAdmin() && `Enable automatic landing ${duration} for new reviews${count ? ' or include the waiting reviews below' : ''}.`}
  <//>`;
}

/** What the viewer may do about the grant. It lands without asking, so giving
 * one is an owner's.
 * @param {{lane:any,active:boolean,duration:string,waiting:any[],reload:()=>Promise<void>}} props - Saved policy and earlier reviews
 * @returns {Markup} The buttons, or nothing for who may use none */
function GrantActions({ lane, active, duration, waiting, reload }) {
  const automatic = lane.approvalMode === 'automatic';
  const gives = isAdmin();
  const revokes = active && laneRights(lane).runs;
  if (!gives && !revokes) {
    return null;
  }
  /** Stop future landings under this grant. */
  async function revoke() {
    await api.post('/merge-queue', {
      id: lane.project,
      base: lane.base,
      action: 'revoke',
    });
    await reload();
  }
  const give = automatic ? 'Enable automatic landing' : `Approve ${duration}`;
  return html`<div class="row control-row" data-size="small">
    ${revokes && html`<${ActionButton} onClick=${revoke}>Revoke<//>`}
    ${gives && !(active && automatic) && html`<${ActionButton} onClick=${() => activate(lane, waiting, false, reload)}>${give}<//>`}
    ${gives && waiting.length > 0 && html`<${ActionButton} onClick=${() => activate(lane, waiting, true, reload)}>Include waiting work (${waiting.length})<//>`}
  </div>`;
}

/** @param {{lane:any,reload:()=>Promise<void>,locked?:boolean}} props - A saved
 * project branch, and whether only its state shows
 * @returns {Markup} Current authorization, separate from the editable draft */
export function GrantControls({ lane, reload, locked = false }) {
  const automatic = lane.approvalMode === 'automatic';
  const active = lane.grant?.until > Date.now();
  const duration = automatic ? 'until revoked' : `for ${lane.approvalHours} h`;
  const waiting = /** @type {any[]} */ (lane.entries).filter(
    e => ['Waiting', 'Landing'].includes(e.category) && !e.approved
  );
  return html`<div class="stack small">
    <div class="row">
      <${Badge} tone=${active ? 'warn' : 'info'}
        >${automatic ? 'Automatic landing' : 'Standing approval'} ·
        ${active ? 'On' : 'Off'}<//
      >
      ${active ? html`<span>Approved by <${UserLink} actor=${lane.grant.actor} via="web" /> ${automatic ? 'until revoked' : `until ${new Date(lane.grant.until).toLocaleString()}`}</span>` : null}
    </div>
    ${!active && grantPrompt(lane, duration, waiting.length)}
    <span>${checks(lane)}</span>
    ${!locked && html`<${GrantActions} ...${{ lane, active, duration, waiting, reload }} />`}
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
  return html`<div class="row">
    <${ActionButton} onClick=${approve}
      >Approve all waiting landings (${pending.length})<//
    >
  </div>`;
}
