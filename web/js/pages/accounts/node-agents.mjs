import { useEffect, useState } from 'preact/hooks';

import { Modal } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { InstalledBadge, LoginBadge } from '../../components/providers.mjs';
import { ActionsCell } from '../../components/row-actions.mjs';
import { RowCards } from '../../components/row-cards.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { Card } from '../../components/ui/card.mjs';
import { ACTIONS_COLUMN } from '../../components/ui/data-table.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { providerLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { canRun } from '../../lib/provider-hosts.mjs';
import { useAccounts } from '../../lib/resources.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { unreachable } from '../nodes/reach.mjs';
import { NodeAgentSignIn } from './node-agent-sign-in.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** How often the nodes reload: a satellite reports this often. */
const REFRESH_MS = 15_000;

/** The agent CLIs a node reports, in the order they are listed. */
const AGENT_CLIS = ['claude', 'codex', 'opencode', 'grok', 'copilot'];

/** Those whose account can be signed in on another node from here. */
const SIGNS_IN = new Set(['claude', 'codex', 'grok', 'copilot']);

/**
 * Whether a node's account report has a provider signed in: all that is known
 * of a node that does not report its CLIs.
 *
 * @param {any} node - A /cluster/status entry
 * @param {any[]} accounts - Every account
 * @param {string} id - The provider
 * @returns {true | undefined} True when one of its accounts is signed in there
 */
const signedInByAccount = (node, accounts, id) => {
  const logins = Array.isArray(node.stats?.logins) ? node.stats.logins : [];
  const found = logins.some(
    (/** @type {any} */ login) =>
      login?.signedIn === true &&
      accounts.some(item => item.id === login.id && item.provider === id)
  );

  return found || undefined;
};

/**
 * What a node says of one CLI. Nobody checked the report's shape and it is
 * another machine's word, so only booleans and the version are taken from it.
 *
 * @param {any} node - A /cluster/status entry
 * @param {string} id - A provider the dashboard knows
 * @returns {{ id: string, enabled: boolean, detected: { installed: boolean, version?: string, authenticated?: boolean }, login: { needed: boolean } } | null}
 * The CLI, or null when the node says nothing of it
 */
export const nodeAgent = (node, id) => {
  const list = Array.isArray(node.stats?.agents) ? node.stats.agents : [];
  const entry = list.find((/** @type {any} */ item) => item?.id === id);
  if (!entry) {
    return null;
  }

  const installed = entry.detected?.installed === true;
  const version = entry.detected?.version;
  // Without the CLI there is no login to speak of.
  const authenticated = installed ? entry.detected?.authenticated : undefined;

  return {
    id,
    enabled: entry.enabled !== false,
    detected: {
      installed,
      version:
        typeof version === 'string' && version
          ? version.slice(0, 40)
          : undefined,
      authenticated:
        typeof authenticated === 'boolean' ? authenticated : undefined,
    },
    login: { needed: entry.login?.needed !== false },
  };
};

/**
 * @typedef {object} AgentRow
 * @property {string} id - The provider
 * @property {ReturnType<typeof nodeAgent>} reported - What the node says
 * @property {any} login - What the login badge shows
 * @property {boolean | undefined} signedIn - Whether it is signed in there
 * @property {boolean} signsIn - Whether it can be signed in from here
 */

/**
 * The rows of one node's table.
 *
 * @param {any} node - A /cluster/status entry
 * @param {{ accounts: any[], done: string[], blocked: boolean }} known - Every
 * account, the sign-ins that just worked, and whether the node is out of reach
 * @returns {AgentRow[]} A row for each CLI that can run on the node
 */
export const agentRows = (node, { accounts, done, blocked }) =>
  AGENT_CLIS.filter(id => canRun(node, id)).map(id => {
    const reported = nodeAgent(node, id);
    const signedIn = done.includes(`${node.id}:${id}`)
      ? true
      : (reported?.detected.authenticated ??
        (reported ? undefined : signedInByAccount(node, accounts, id)));

    return {
      id,
      reported,
      signedIn,
      login: {
        enabled: reported?.enabled ?? true,
        detected: { authenticated: signedIn },
        login: reported?.login,
      },
      signsIn:
        !blocked && SIGNS_IN.has(id) && reported?.detected.installed !== false,
    };
  });

/**
 * @param {{ row: AgentRow, node: any, onSignIn: () => void }} props - The row,
 * its node and what opens the sign-in
 * @returns {Markup} The table row
 */
const Row = ({ row: { id, reported, signedIn, login, signsIn }, ...props }) => {
  const label = providerLabel(id);
  const action = signedIn ? 'Sign in again' : 'Sign in';

  return html`<tr>
    <th scope="row">${label}</th>
    <td class="row-state">
      ${
        reported
          ? html`<${InstalledBadge} provider=${reported} />`
          : html`<span class="muted">Unknown</span>`
      }
    </td>
    <td data-label="Logged in"><${LoginBadge} provider=${login} /></td>
    <${ActionsCell}>
      ${
        signsIn && isAdmin()
          ? html`<button
              type="button"
              class="small"
              aria-label=${`${action} to ${label} on ${props.node.name}`}
              onClick=${props.onSignIn}
            >
              <${Icon} name="login" />${action}
            </button>`
          : null
      }
    <//>
  </tr>`;
};

/**
 * @param {{ node: any, rows: AgentRow[] }} props - The node and its rows
 * @returns {Markup} How to install what it is missing, or nothing
 */
const Missing = ({ node, rows }) => {
  const missing = rows
    .filter(row => row.reported?.detected.installed === false)
    .map(row => row.id);

  return missing.length > 0
    ? html`<p class="muted small">
        Missing CLIs, to install on ${node.name}:${' '}
        <code>vespiary install agents ${missing.join(',')}</code>
      </p>`
    : null;
};

/**
 * One satellite's CLIs: what it last reported, and why it cannot be reached.
 *
 * @param {{ node: any, selfId: string, accounts: any[], done: string[], onSignIn: (provider: string) => void }} props
 * The node, the node serving the dashboard, every account, the sign-ins that
 * just worked and what opens one
 * @returns {Markup} The card
 */
const NodeCard = ({ node, selfId, accounts, done, onSignIn }) => {
  const reason = unreachable(node, selfId, 'account.login', 'sign-ins');
  const offline = node.tunnel?.connected === false && node.tunnel.version;
  const rows = agentRows(node, { accounts, done, blocked: Boolean(reason) });
  const reports = rows.some(row => row.reported);
  const title = `Agent CLIs on ${node.name}`;

  return html`<${Card}
    title=${title}
    actions=${offline ? html`<${Badge} tone="warn">Offline<//>` : null}
  >
    ${reason ? html`<p class="muted">${reason}${reports ? ' The table shows what it last reported.' : ''}</p>` : null}
    ${
      reports || reason
        ? null
        : html`<p class="muted">
            ${node.name} hasn’t reported its CLIs yet. If this stays, update
            Vespiary on it.
          </p>`
    }
    ${
      reports || !reason
        ? html`<${RowCards}
            caption=${title}
            columns=${['Provider', 'Installed', 'Logged in', ACTIONS_COLUMN]}
          >
            ${rows.map(row => html`<${Row} key=${row.id} row=${row} node=${node} onSignIn=${() => onSignIn(row.id)} />`)}
          <//>`
        : null
    }
    <${Missing} node=${node} rows=${rows} />
  <//>`;
};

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
 * @param {any} node - A /cluster/status entry
 * @returns {boolean} Whether it is a satellite
 */
const isSatellite = node => node.role === 'satellite';

/**
 * The other nodes that run agents, as far as this dashboard shows them.
 *
 * @param {any} cluster - GET /cluster/status, once loaded
 * @returns {{ satellites: any[], members: any[] }} The nodes with a table, and
 * those with a dashboard of their own
 */
const otherNodes = cluster => {
  const others = (cluster?.nodes ?? []).filter(
    (/** @type {any} */ node) =>
      node.id !== cluster.nodeId && AGENT_CLIS.some(id => canRun(node, id))
  );

  return {
    // A Mac runs local models only, which need no login.
    satellites: others.filter(
      (/** @type {any} */ node) =>
        isSatellite(node) && node.platform !== 'darwin'
    ),
    members: others.filter((/** @type {any} */ node) => !isSatellite(node)),
  };
};

/**
 * The agent CLIs of every other node that runs jobs, each with a sign-in that
 * runs there: the lead node's way to sign its satellites in.
 *
 * @param {{ reviews?: Map<string, (() => Promise<boolean>) | undefined> }} props
 * Outstanding terms by account
 * @returns {Markup} A card for each satellite, a line for each member
 */
export const NodeAgents = ({ reviews }) => {
  const cluster = useResource(
    signal => api.get('/cluster/status', { signal }),
    [],
    { events: ['node.*'], intervalMs: REFRESH_MS }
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
    ${satellites.map(
      node =>
        html`<${NodeCard}
          key=${node.id}
          node=${node}
          selfId=${cluster.data.nodeId}
          accounts=${list}
          done=${done}
          onSignIn=${(/** @type {string} */ provider) => setSigning({ node, provider })}
        />`
    )}
    ${members.map(
      node =>
        html`<p key=${node.id} class="muted">
          ${node.name} is a member of the cluster: open its own dashboard to see
          and sign in its agents.
        </p>`
    )}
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
