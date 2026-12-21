import { ActionButton } from '../../components/buttons.mjs';
import { CliCommands } from '../../components/cli-commands.mjs';
import { Icon } from '../../components/icons.mjs';
import { Entry, KeyValues } from '../../components/key-values.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import { Badge, Card, ErrorNotice } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Whether the signer's detail says more than its badge: a reachable signer
 * reports a bare "ok".
 *
 * @param {{ reachable?: boolean, detail?: string }} data - GET /security/signer
 * @returns {boolean} True when the detail is worth showing
 */
export const signerDetail = data =>
  Boolean(data.detail) && !(data.reachable && data.detail === 'ok');

/**
 * Whether signing is on and the signer answers.
 *
 * @param {{ data: any }} props - GET /security/signer
 * @returns {Markup} The key-value list
 */
export const SignerState = ({ data }) =>
  html`<${KeyValues}>
    <${Entry} term="Signing">
      ${data.enabled ? html`<${Badge} tone="ok">on<//>` : html`<${Badge} tone="neutral">off<//>`}
      <${Tooltip} content="The executor.signing setting" toggleOnClick=${false}
        ><a class="setting-link" href=${href('/settings/executor')}
          ><${Icon} name="settings" />Change in settings</a
        ><//
      >
    <//>
    <${Entry} term="Signer">
      ${data.reachable ? html`<${Badge} tone="ok">reachable<//>` : html`<${Badge} tone=${data.enabled ? 'danger' : 'neutral'}>unreachable<//>`}
      ${signerDetail(data) ? html`<span class="muted small">${data.detail}</span>` : null}
    <//>
    <${Entry} term="Socket"><code>${data.socket}</code><//>
  <//>`;

/**
 * Whether this node reaches the commit signer that keeps the signing key away
 * from the agents, for the profiles that sign with it.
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
    return html`<${SkeletonCard} label="Loading signer" />`;
  }
  if (signer.data) {
    state = html`<${SignerState} data=${signer.data} />`;
  }

  return html`<div class="stack">
    <${Card}
      title="Commit signer"
      actions=${html`<${CliCommands} commands=${['vespiary signer status']} />`}
    >
      <p class="muted">
        Profiles set to sign with the commit signer use it on each node. It
        holds the signing key, so agents get signatures but never the key.
      </p>
      <${ErrorNotice} error=${signer.error} retry=${signer.reload} />
      ${state}
      <div class="row end">
        <${ActionButton} class="small" onClick=${signer.reload}
          ><${Icon} name="refresh" />Check again<//
        >
      </div>
    <//>
  </div>`;
};
