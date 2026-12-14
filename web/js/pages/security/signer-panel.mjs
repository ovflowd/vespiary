import { ActionButton } from '../../components/buttons.mjs';
import {
  Badge,
  Card,
  CliHint,
  Entry,
  ErrorNotice,
  Loading,
} from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Whether signing is on and the signer answers.
 *
 * @param {{ data: any }} props - GET /security/signer
 * @returns {Markup} The key-value list
 */
const SignerState = ({ data }) =>
  html`<dl class="kv">
    <${Entry} term="Signing">
      ${data.enabled ? html`<${Badge} tone="ok">on<//>` : html`<${Badge} tone="neutral">off<//>`}
      <a class="small" href=${href('/settings/executor')}>executor.signing</a>
    <//>
    <${Entry} term="Signer">
      ${data.reachable ? html`<${Badge} tone="ok">reachable<//>` : html`<${Badge} tone=${data.enabled ? 'danger' : 'neutral'}>unreachable<//>`}
      <span class="muted small">${data.detail}</span>
    <//>
    <${Entry} term="Socket"><code>${data.socket}</code><//>
  </dl>`;

/**
 * Whether this node reaches the commit signer that keeps the signing key away
 * from the agents.
 *
 * @returns {Markup} The panel
 */
export const SignerPanel = () => {
  const signer = useResource(
    signal => api.get('/security/signer', { signal }),
    []
  );
  /** @type {Markup} */
  let state = null;
  if (signer.loading) {
    state = html`<${Loading} />`;
  } else if (signer.data) {
    state = html`<${SignerState} data=${signer.data} />`;
  }

  return html`<div class="stack">
    <${Card} title="Commit signer">
      <${ErrorNotice} error=${signer.error} retry=${signer.reload} />
      ${state}
      <div class="row end">
        <${ActionButton} class="small" onClick=${signer.reload}>Check again<//>
      </div>
    <//>
    <${CliHint} cli="vespiary signer status" />
  </div>`;
};
