import { SkeletonRow } from '../../components/skeleton.mjs';
import { TunnelDetails } from '../../components/tunnel-status.mjs';
import { Connections } from '../../components/tunnel-summary.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { useResource } from '../../lib/use-resource.mjs';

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
    ${tunnel.data ? html`<${TunnelDetails} view=${tunnel.data} health=${node.health} history=${html`<${Connections} key=${node.id} fixed=${node.id} nodes=${[node]} />`} />` : null}
    ${tunnel.loading && !tunnel.data ? html`<${SkeletonRow} />` : null}
  </div>`;
};
