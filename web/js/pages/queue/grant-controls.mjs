import { ActionButton } from '../../components/buttons/action-button.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { LandingChange } from '../../components/landing-change.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { signIn } from '../../lib/session.mjs';
import { toast } from '../../lib/toast.mjs';
import { mergeEntryName } from './merge-entry-name.mjs';

/** @import {Markup} from '../../types.d.ts' */

/** @param {any} lane - Saved queue
 * @returns {string} What proof the owner requires */
function checks(lane) {
  if (!lane.requiredChecks) {
    return 'Branch protection must name a required GitHub check.';
  }
  if (!lane.requiredChecks.length) {
    return 'No additional GitHub checks. Without queue commands, review alone can allow landing.';
  }
  return `Required GitHub checks · ${lane.requiredChecks.join(', ')}`;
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
  await signIn();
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
/** @param {{lane:any,reload:()=>Promise<void>}} props - A saved project branch
 * @returns {Markup} Current authorization, separate from the editable draft */
export function GrantControls({ lane, reload }) {
  const automatic = lane.approvalMode === 'automatic';
  const active = lane.grant?.until > Date.now();
  const duration = automatic ? 'until revoked' : `for ${lane.approvalHours} h`;
  const waiting = /** @type {any[]} */ (lane.entries).filter(
    e => ['Waiting', 'Landing'].includes(e.category) && !e.approved
  );
  const inactive = lane.grant
    ? 'Window expired. Approve again to restart.'
    : 'An owner must activate with a passkey.';
  /** Stop future landings under this grant. */
  async function revoke() {
    await api.post('/merge-queue', {
      id: lane.project,
      base: lane.base,
      action: 'revoke',
    });
    await reload();
  }
  return html`<div class="stack small">
    <div class="row">
      <${Badge} tone=${active ? 'warn' : 'info'}
        >${automatic ? 'Automatic landing' : 'Standing approval'} ·
        ${active ? 'On' : 'Off'}<//
      >
      ${active ? html`<span>Approved by <${UserLink} actor=${lane.grant.actor} via="web" /> ${automatic ? 'until revoked' : `until ${new Date(lane.grant.until).toLocaleString()}`}</span>` : inactive}
    </div>
    <span>${checks(lane)}</span>
    <div class="control-row" data-size="small">
      ${active && html`<${ActionButton} onClick=${revoke}>Revoke<//>`}
      ${(!active || !automatic) && html`<${ActionButton} onClick=${() => activate(lane, waiting, false, reload)}>${automatic ? 'Enable automatic landing' : `Approve ${duration}`}<//>`}
      ${waiting.length > 0 && html`<${ActionButton} onClick=${() => activate(lane, waiting, true, reload)}>Include waiting work (${waiting.length})<//>`}
    </div>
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
  return html`<div class="row">
    <${ActionButton} onClick=${approve}
      >Approve all waiting landings (${pending.length})<//
    >
  </div>`;
}
