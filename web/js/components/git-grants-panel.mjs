import { html } from '../lib/html.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { GROUPS } from './git-permission-picker.mjs';
import { Badge } from './ui/badge.mjs';
import { Time } from './ui/time.mjs';

/** @import { Markup } from '../types.d.ts' */

const STATES = /** @type {const} */ ({
  granted: ['ok', 'Granted'],
  missing: ['danger', 'Missing'],
  unverified: ['warn', 'Unverified'],
  expired: ['danger', 'Expired'],
});

/**
 * Display capabilities and what the host was able to verify.
 * @param {{account:any, now?:number, onVerify:()=>Promise<void>, onEdit:()=>void, onToggleCiWrite?:()=>Promise<void>}} props - Grant report and actions
 * @returns {Markup} Connection permissions
 */
export const GitGrantsPanel = ({
  account,
  now = Date.now(),
  onVerify,
  onEdit,
  onToggleCiWrite,
}) => {
  const { inspection, needs } = account.connection;
  const expired = account.expiresAt !== null && account.expiresAt <= now;
  const needsMore = Object.keys(needs).length > 0;
  return html`<section class="stack" aria-label="Current grants">
    <div class="row control-row wrap">
      <strong>Current grants</strong>
      ${needsMore ? html`<${Badge} tone="warn">Needs more permissions<//>` : null}
      ${expired ? html`<${Badge} tone="danger">Credential expired<//>` : null}
    </div>
    <div class="muted small">
      Signed in as ${inspection.login} ·
      ${inspection.organizations ?? 'Unknown'} organizations ·
      ${inspection.repositories ?? 'Unknown'} repositories
    </div>
    <div class="muted small">
      Last verified <${Time} at=${inspection.verifiedAt} />
      ${account.expiresAt ? html` · Expires <${Time} at=${account.expiresAt} />` : null}
    </div>
    <ul class="stack">
      ${GROUPS.map(([id, title, read, write]) => {
        const grant = inspection.grants.find(
          (/** @type {any} */ entry) => entry.capability === id
        );
        if (!grant && !needs[id]) {
          return null;
        }
        const access = needs[id] ?? grant.access;
        const current = needs[id] ? 'missing' : grant.status;
        const state = expired ? 'expired' : current;
        const [tone, label] =
          STATES[/** @type {keyof typeof STATES} */ (state)];
        return html`<li key=${id}>
          <div class="row wrap">
            ${title} (${access})
            <${Badge} tone=${tone}>${label}<//>
            ${grant?.source === 'probe' ? html`<span class="muted small">Read probe</span>` : null}
          </div>
          ${state !== 'granted' ? html`<div class="muted small">${access === 'write' ? write : read}</div>` : null}
        </li>`;
      })}
    </ul>
    ${inspection.scopes?.length ? html`<p class="muted small">Reported scopes ${inspection.scopes.join(', ')}</p>` : null}
    <div class="row control-row wrap">
      <${ActionButton} onClick=${onVerify}>Verify now<//>
      <button type="button" onClick=${onEdit}>
        ${needsMore || expired ? 'Re-authorize' : 'Edit permissions'}
      </button>
      ${onToggleCiWrite ? html`<${ActionButton} opensDialog=${account.connection.selection.ci !== 'write'} onClick=${onToggleCiWrite}>${account.connection.selection.ci === 'write' ? 'Disable CI write' : 'Allow CI write'}<//>` : null}
    </div>
  </section>`;
};
