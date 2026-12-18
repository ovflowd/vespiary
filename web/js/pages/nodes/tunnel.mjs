import { TunnelDetails } from '../../components/tunnel-status.mjs';
import { CliHint, ErrorNotice, Loading } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** How often the open dialog reloads the tunnel's stats. */
const REFRESH_MS = 5000;

/**
 * A satellite's tunnel as the primary holds it, kept fresh while the dialog
 * is open.
 *
 * @param {{ node: any }} props - The node (a /cluster/status entry)
 * @returns {Markup} The dialog's content
 */
export const NodeTunnel = ({ node }) => {
  const tunnel = useResource(
    signal =>
      api.get(`/nodes/${encodeURIComponent(node.id)}/tunnel`, { signal }),
    [node.id],
    { intervalMs: REFRESH_MS }
  );

  return html`<div class="card-flow">
    <${ErrorNotice} error=${tunnel.error} retry=${tunnel.reload} />
    ${tunnel.data ? html`<${TunnelDetails} view=${tunnel.data} />` : null}
    ${tunnel.loading && !tunnel.data ? html`<${Loading} />` : null}
    <${CliHint} cli=${`vespiary nodes tunnel ${node.id}`} />
  </div>`;
};
