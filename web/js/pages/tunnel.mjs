import { useContext, useState } from 'preact/hooks';

import { Connections, TunnelSummary } from '../components/tunnel-summary.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { html } from '../lib/html.mjs';
import { location, href } from '../lib/router.mjs';
import { TunnelContext } from '../lib/tunnel.mjs';
import { AddNodeDialog } from './nodes/add-node.mjs';

/** @import { Markup } from '../types.d.ts' */

/** Keep enrollment available while monitoring the local listener.
 * @returns {Markup} Tunnel page
 */
export const TunnelPage = () => {
  const hub = useContext(TunnelContext);
  const [adding, setAdding] = useState(false);
  const query = location.value.query;
  if (query.get('history') === 'all' && hub?.data?.transport === 'hub') {
    const nodes = hub.data.satellites;
    const node = nodes.find(
      (/** @type {{id:string}} */ item) => item.id === query.get('node')
    );
    return html`<${PageHeader} title="Tunnel history"
        ><a href=${href('/tunnel')}>Back to Tunnel</a><//
      >
      <${Connections}
        key=${node?.id}
        nodes=${nodes}
        initialNode=${node?.id}
        all
      />`;
  }
  return html`<${TunnelSummary}
      view=${hub?.data}
      onAdd=${() => setAdding(true)}
      error=${hub?.error ? html`<${ErrorNotice} error=${hub.error} retry=${hub.reload} />` : null}
    />
    <${AddNodeDialog} open=${adding} onClose=${() => setAdding(false)} />`;
};
