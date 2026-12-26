import { needsSignIn } from '../../components/account-status.mjs';
import { ActionMenu } from '../../components/action-menu.mjs';
import { ActionButton } from '../../components/buttons/action-button.mjs';
import { CliCommands } from '../../components/cli-commands.mjs';
import { Icon } from '../../components/icons.mjs';
import { MarketplaceDetail } from '../../components/marketplace.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { DataTable } from '../../components/ui/data-table.mjs';
import { Time } from '../../components/ui/time.mjs';
import {
  PROVIDERS,
  AUTH_KIND_LABELS,
  PLATFORMS,
} from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { integrationStatus, kindInfo } from '../../lib/integration-kinds.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { href } from '../../lib/router.mjs';
import { settingsPath } from '../../lib/settings-search.mjs';
import { methodsFor, HINTS } from '../git/account-form.mjs';
import { Activity } from './activity.mjs';
import { RemoveAction } from './card.mjs';
import { GROUP_TITLES, sectionOf, sectionPath } from './sections.mjs';

/** @import { Listing } from '../../lib/marketplace.mjs' */
/** @import { Markup } from '../../types.d.ts' */

/** Agent kinds that are a model server on the node, not an account. */
export const LOCAL_KINDS = new Set(['ollama', 'mlx']);

/**
 * @param {any} kind - Server kind
 * @param {any[]} connections - Instances of this kind
 * @param {number|null} count - Known connections
 * @returns {Listing} Browse entry
 */
export const listing = (kind, connections, count) => {
  const info = kindInfo(kind.kind, kind.group);
  const status = count ? `${count} connected` : 'Available';
  return {
    id: kind.kind,
    kindLabel: GROUP_TITLES[kind.group],
    license: 'BUSL-1.1 · Vespiary adapter',
    icon: kind.kind,
    name: kind.label,
    mark: 'builtIn',
    category: kind.group,
    description: info.description,
    tags: [info.tag, ...(kind.signIn ? ['Sign-in'] : [])],
    count,
    recent: Math.max(0, ...connections.map(item => item.checkedAt ?? 0)),
    meta: count === null ? 'Unknown' : status,
  };
};

/**
 * @param {{connection:any,reload:()=>void,onSignIn:(item:any)=>void}} props - Installed connection
 * @returns {Markup} One line with its state and actions
 */
const Connection = ({ connection, reload, onSignIn }) => {
  const status = integrationStatus(connection.status);
  const label = needsSignIn(connection) ? 'Sign in' : 'Reconnect';
  return html`<li>
    <strong class="truncate">${connection.name}</strong>
    <${Badge} tone=${status.tone}>${status.label}<//>
    <span class="connection-actions">
      <${ActionMenu} label=${`More actions for ${connection.name}`}>
        ${
          connection.signIn &&
          connection.status !== 'disabled' &&
          html`<button
            type="button"
            class="small ghost"
            onClick=${() => onSignIn(connection)}
          >
            <${Icon} name="login" />${label}
          </button>`
        }
        <${RemoveAction} item=${connection} reload=${reload} />
      <//>
    </span>
    <span class="small muted">
      ${connection.detail}${connection.checkedAt ? html` · checked <${Time} at=${connection.checkedAt} />` : null}
    </span>
  </li>`;
};

/**
 * @param {{connections:any[]|null,reload:()=>void,onSignIn:(item:any)=>void}} props - Installed connections, or null while unknown
 * @returns {Markup} One row each
 */
const ConnectionList = ({ connections, reload, onSignIn }) => {
  if (!connections?.length) {
    return html`<p>
      ${connections ? 'No connections yet' : 'Connection status unknown'}
    </p>`;
  }
  return html`<ul class="connection-list">
    ${connections.map(connection => html`<${Connection} key=${connection.id} connection=${connection} reload=${reload} onSignIn=${onSignIn} />`)}
  </ul>`;
};

/**
 * Describe the credentials the connection form accepts.
 * @param {any} kind - Server kind
 * @returns {{label:string,help:string}[]} Modes for this provider
 */
const connectionModes = kind => {
  if (kind.group === 'git') {
    return methodsFor(kind.kind)
      .filter(method => method.value !== 'github-app' || kind.kind === 'github')
      .map(method => ({ label: method.label, help: HINTS[method.value] }));
  }
  if (kind.group === 'file') {
    const password = {
      label: 'Password',
      help: 'Use the remote user’s password.',
    };
    return kind.kind === 'smb'
      ? [password]
      : [
          {
            label: 'Private key',
            help: 'Use the remote user’s SSH key and pin the server’s host key.',
          },
          password,
        ];
  }
  if (kind.group === 'ci') {
    return [
      {
        label: 'Runner pool',
        help: 'Install runner slots on the node, then add a pool using a GitHub integration, App or token.',
      },
    ];
  }
  if (LOCAL_KINDS.has(kind.kind)) {
    return [
      {
        label: 'Local model',
        help: 'Install a model on each node that runs jobs, then set the provider’s model in Settings.',
      },
    ];
  }
  const platform = PLATFORMS.find(item => item.id === kind.kind);
  if (platform) {
    return [
      {
        label: platform.pairs
          ? 'Pair by QR code'
          : platform.secrets.map(secret => secret.label).join(' + '),
        help: platform.steps[0],
      },
    ];
  }
  const provider = PROVIDERS.find(item => item.id === kind.kind);
  return Object.entries(provider?.auth ?? {}).map(([mode, help]) => ({
    label: AUTH_KIND_LABELS[mode] ?? mode,
    help,
  }));
};

/**
 * @param {{kind:any}} props - Selected kind
 * @returns {Markup} Supported connection methods
 */
const ModeTable = ({ kind }) => {
  const modes = connectionModes(kind);
  return html`
    <h3>Connection modes</h3>
    <${DataTable}
      caption="Connection modes"
      columns=${['Provider', 'Mode', 'Setup']}
    >
      ${
        modes.length
          ? modes.map(
              ({ label, help }) =>
                html`<tr>
                  <td>${kind.label}</td>
                  <td>${label}</td>
                  <td>${help}</td>
                </tr>`
            )
          : html`<tr>
              <td>${kind.label}</td>
              <td>${kind.group}</td>
              <td><code>${kind.add}</code></td>
            </tr>`
      }
    <//>
  `;
};

/**
 * @param {any} kind - Catalogue entry
 * @param {()=>void} onAdd - Open setup
 * @param {string} [url] - Provider key creation page
 * @returns {Markup} Setup controls
 */
const connectionActions = (kind, onAdd, url) => {
  const verb =
    LOCAL_KINDS.has(kind.kind) || kind.group === 'ci' ? 'Configure' : 'Add';
  return html`<${ActionButton} class="primary" onClick=${onAdd}
      >${`${verb} ${kind.label}`}<//
    >
    ${url ? html`<a class="button" href=${url} target="_blank" rel="noopener noreferrer">Create key</a>` : null}
    <${CliCommands} commands=${[kind.add]} />`;
};

/**
 * @param {{kind:any,connections:any[]|null,reload:()=>void,onAdd:()=>void,onSignIn:(item:any)=>void}} props - Connection controls
 * @returns {Markup} Setup modes and installed instances
 */
export const IntegrationDetail = ({
  kind,
  connections,
  reload,
  onAdd,
  onSignIn,
}) => {
  const provider = PROVIDERS.find(item => item.id === kind.kind);
  const item = listing(kind, connections ?? [], connections?.length ?? null);

  const platform = PLATFORMS.find(entry => entry.id === kind.kind);
  const manage = sectionPath(sectionOf(kind.group));
  const local = LOCAL_KINDS.has(kind.kind);
  return html`<${MarketplaceDetail}
    item=${item}
    action=${connectionActions(kind, onAdd, provider?.createKeyUrl)}
    metadata=${html`<div class="stack">
      <a href="https://github.com/ovflowd/vespiary/tree/main/src/integrations"
        >Vespiary · BUSL-1.1 ↗</a
      >
      ${provider ? html`<a href=${provider.site}>${provider.label} documentation ↗</a>` : null}
      <a href=${href(manage)}>Manage ${GROUP_TITLES[kind.group]}</a>
      <h3>Connections</h3>
      <${ConnectionList}
        connections=${connections}
        reload=${reload}
        onSignIn=${onSignIn}
      />
    </div>`}
    permissions=${html`
      <h3>Capabilities and permissions</h3>
      <p>
        Review sign-in and credential access before connecting. Jobs inherit the
        configured project and sandbox permissions.
      </p>
    `}
    requirements=${html`<${ModeTable} kind=${kind} />`}
    versions=${html`<${DataTable}
      caption="Adapter versions"
      columns=${['Version', 'Size', 'Date', 'Setup']}
      ><tr>
        <td>Bundled with Vespiary</td>
        <td>Included</td>
        <td>—</td>
        <td><${ActionButton} onClick=${onAdd}>Configure<//></td>
      </tr><//
    >`}
    history=${isAdmin() ? html`<${Activity} category=${kind.group} names=${[kind.kind, ...(connections ?? []).flatMap(row => [row.id, row.ref, row.name]).filter(Boolean)]} q="" receipts=${[]} />` : null}
  >
    ${
      platform
        ? html`<ol>
            ${platform.steps.map(step => html`<li>${step}</li>`)}
          </ol>`
        : null
    }
    ${kind.kind === 'perplexity' ? html`<p>Enable Perplexity in <a href=${href(settingsPath('providers', 'perplexity'))}>provider settings</a> before running jobs. Use <strong>Test</strong> on its card under Installed to check the key without running a job.</p>` : null}
    ${local ? html`<a href=${href(`/integrations/models?category=${kind.kind}`)}>Browse models</a>` : null}
  <//>`;
};
