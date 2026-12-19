import { useContext, useState } from 'preact/hooks';

import { TunnelSummary } from '../components/tunnel-summary.mjs';
import { ErrorNotice } from '../components/ui.mjs';
import { html } from '../lib/html.mjs';
import { TunnelContext } from '../lib/tunnel.mjs';
import { AddNodeDialog } from './nodes/add-node.mjs';

/** Keep enrollment available while monitoring the local listener.
 * @returns {import('../types.d.ts').Markup} Tunnel page
 */
export const TunnelPage = () => {
  const hub = useContext(TunnelContext);
  const [adding, setAdding] = useState(false);
  return html`<${TunnelSummary}
      view=${hub?.data}
      onAdd=${() => setAdding(true)}
      error=${hub?.error ? html`<${ErrorNotice} error=${hub.error} retry=${hub.reload} />` : null}
    />
    <${AddNodeDialog} open=${adding} onClose=${() => setAdding(false)} />`;
};
