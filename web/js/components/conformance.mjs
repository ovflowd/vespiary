import { useEffect, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { ActionButton } from './buttons.mjs';
import { confirmAction } from './dialog.mjs';
import { Badge } from './ui.mjs';

/** @import {Markup} from '../types.d.ts' */

/**
 * @param {{results:any}} props - Latest live and offline checks on this node
 * @returns {Markup} Role outcomes with dates
 */
export const Verification = ({ results }) =>
  html`<div aria-live="polite">
    ${['live', 'offline'].flatMap(kind =>
      ['job', 'orchestrator'].map(role => {
        const row = results?.[kind]?.[role];
        if (!row) {
          return null;
        }
        const liveLabel = row.ok ? 'Verified as' : 'Live';
        const label = kind === 'live' ? liveLabel : 'Offline';
        return html`<div>
          <${Badge}
            tone=${row.ok ? 'ok' : 'warn'}
            detail=${`v${row.version} on ${row.node}`}
          >
            ${`${label} ${role} ${row.ok ? '✓' : 'failed'} (${row.date.slice(0, 10)})`} <//
          >${row.reason && html`<p class="small">${row.reason}</p>`}
        </div>`;
      })
    )}
  </div>`;

/**
 * @param {{provider:any,admin?:boolean,reload?:()=>void}} props - Provider status and access
 * @returns {Markup} Live verification and admin action
 */
export function Conformance({ provider, admin = isAdmin(), reload }) {
  const [results, setResults] = useState(provider.conformance);
  useEffect(() => {
    setResults(provider.conformance);
  }, [provider.conformance]);
  /** A real acceptance spends quota only after explicit confirmation. */
  async function run() {
    const ok = await confirmAction({
      title: `Run live checks for ${provider.label}?`,
      body: 'Two sandbox jobs and one private orchestrator turn use your configured account and may incur charges.',
      confirmLabel: 'Run conformance',
    });
    if (!ok) {
      return;
    }
    const body = await api.post(
      `/providers/${encodeURIComponent(provider.id)}/conform`,
      { live: true, role: 'both' }
    );
    setResults(body.conformance);
    reload?.();
  }
  return html`<${Verification} results=${results} />
    ${admin && html`<${ActionButton} class="small" opensDialog=${true} label=${`Run conformance for ${provider.label}`} onClick=${run}>Run conformance<//>`} `;
}
