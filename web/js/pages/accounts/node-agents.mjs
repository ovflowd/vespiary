import { useEffect, useState } from 'preact/hooks';

import { Modal } from '../../components/dialog.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { providerLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { nodeNames } from '../../lib/node-names.mjs';
import { useAccounts } from '../../lib/resources.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { NodeAgentList } from './node-agent-list.mjs';
import { agentRows, otherNodes } from './node-agent-report.mjs';
import { NodeAgentSignIn } from './node-agent-sign-in.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** How often the nodes reload: a satellite reports this often. */
const REFRESH_MS = 15_000;

/**
 * The sign-ins that just worked and that their node has not reported yet.
 *
 * @param {any} cluster - GET /cluster/status, once loaded
 * @param {any[]} accounts - Every account
 * @returns {[string[], (key: string) => void]} Their `node:provider` keys, and
 * what adds one
 */
const useJustSignedIn = (cluster, accounts) => {
  const [done, setDone] = useState(/** @type {string[]} */ ([]));
  useEffect(() => {
    const said = new Set(
      (cluster?.nodes ?? []).flatMap((/** @type {any} */ node) =>
        agentRows(node, { accounts, done: [], blocked: false })
          .filter(row => row.signedIn)
          .map(row => `${node.id}:${row.id}`)
      )
    );
    // From then on only the node's report counts.
    setDone(keys => keys.filter(key => !said.has(key)));
  }, [cluster]);

  return [done, key => setDone(keys => [...keys, key])];
};

/**
 * @param {{ nodes: any[] }} props - The other members that run agents
 * @returns {Markup} One line for all of them, or nothing
 */
const Members = ({ nodes }) => {
  if (nodes.length === 0) {
    return null;
  }

  const names = nodeNames(nodes.map(node => node.name));

  return html`<p class="muted">
    ${
      nodes.length === 1
        ? `${names} is a member of the cluster: open its own dashboard to see and sign in its agents.`
        : `${names} are members of the cluster: open their own dashboards to see and sign in their agents.`
    }
  </p>`;
};

/**
 * The agent CLIs of the other nodes that run jobs, each with a sign-in that
 * runs there: the lead node's way to sign its satellites in. Any other node
 * shows nothing here.
 *
 * @param {{ reviews?: Map<string, (() => Promise<boolean>) | undefined> }} props
 * Outstanding terms by account
 * @returns {Markup} A row for each satellite, one line for the members
 */
export const NodeAgents = ({ reviews }) => {
  const cluster = useResource(
    signal => api.get('/cluster/status', { signal }),
    [],
    { events: ['node.*', 'leader.changed'], intervalMs: REFRESH_MS }
  );
  const accounts = useAccounts();
  const list = accounts.data?.accounts ?? [];
  const [signing, setSigning] = useState(
    /** @type {{ node: any, provider: string } | null} */ (null)
  );
  const [done, addDone] = useJustSignedIn(cluster.data, list);
  const { satellites, members } = otherNodes(cluster.data);
  /** Closes the dialog.
   * @returns {void} No value */
  const close = () => setSigning(null);

  return html`<${ErrorNotice} error=${cluster.error} retry=${cluster.reload} />
    ${
      satellites.length > 0
        ? html`<${NodeAgentList}
            nodes=${satellites}
            selfId=${cluster.data.nodeId}
            accounts=${list}
            done=${done}
            onSignIn=${(/** @type {any} */ node, /** @type {string} */ provider) => setSigning({ node, provider })}
          />`
        : null
    }
    <${Members} nodes=${members} />
    <${Modal}
      open=${Boolean(signing)}
      title=${signing ? `Sign ${providerLabel(signing.provider)} in on ${signing.node.name}` : ''}
      onClose=${close}
      focusTitle=${true}
    >
      ${
        signing && accounts.data
          ? html`<${NodeAgentSignIn}
              ...${signing}
              cluster=${cluster.data}
              accounts=${list}
              reviews=${reviews}
              onClose=${close}
              onSigned=${() => addDone(`${signing.node.id}:${signing.provider}`)}
              onAdded=${accounts.reload}
            />`
          : null
      }
    <//>`;
};
