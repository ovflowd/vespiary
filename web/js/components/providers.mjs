import { useState } from 'preact/hooks';

import { api, ApiError } from '../lib/api.mjs';
import { INSTALLABLE_AGENTS } from '../lib/constants.mjs';
import { DASH, providerLabel } from '../lib/format.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { ActionButton } from './buttons.mjs';
import { Icon } from './icons.mjs';
import { Badge, Card, DataTable, ErrorNotice, Loading } from './ui.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * The roles a provider could take but does not, with why not.
 *
 * @param {any} provider - An entry of GET /providers
 * @returns {{ roles: string[], problems: string[] }} Roles it can take, and the
 * reasons it cannot take the others
 */
const rolesOf = provider => {
  const blocked = provider.roles ?? {};
  const capable = provider.capabilities ?? {};
  const roles = [
    !blocked.orchestrator && capable.orchestrator && 'orchestrator',
    !blocked.swarm && capable.swarm && 'swarm worker',
    !blocked.research && 'research',
  ].filter(role => typeof role === 'string');
  const problems = [blocked.orchestrator, blocked.swarm].filter(Boolean);

  return { roles, problems };
};

/**
 * A local model runtime has no login: whether its server answers stands in.
 *
 * @param {{ local: any }} props - `detected.local` of the provider
 * @returns {Markup} A badge
 */
const ServerBadge = ({ local }) => {
  if (local.running) {
    return html`<${Badge} tone="ok">server up<//>
      <div class="muted small">no login needed</div>`;
  }

  return local.installed
    ? html`<${Badge} tone="warn">server down<//>`
    : html`<span class="muted">no login needed</span>`;
};

/**
 * The models a local runtime has, under its installed cell.
 *
 * @param {{ local: any }} props - `detected.local` of the provider
 * @returns {Markup} The model list, or nothing without models
 */
const LocalModels = ({ local }) => {
  if (!local?.running || local.models.length === 0) {
    return null;
  }

  const names = local.models.map((/** @type {any} */ model) => model.name);

  return html`<div class="muted small" title=${names.join('\n')}>
    ${names.length} model${names.length === 1 ? '' : 's'}:
    ${names.slice(0, 3).join(', ')}${names.length > 3 ? '…' : ''}
  </div>`;
};

/**
 * Whether a CLI is logged in on this node, when the daemon can tell: through
 * its default home or an enabled account. A missing login this node does not
 * need (it runs no jobs, and does not run the provider as orchestrator) is
 * not a warning.
 *
 * @param {{ provider: any }} props - An entry of GET /providers
 * @returns {Markup} A badge, or "unknown"
 */
export const LoginBadge = ({ provider }) => {
  const local = provider.detected?.local;
  if (local) {
    return html`<${ServerBadge} local=${local} />`;
  }

  const authenticated = provider.detected?.authenticated;
  const login = provider.login ?? {};

  if (authenticated === true) {
    return html`<${Badge} tone="ok">yes<//>
      ${login.account ? html`<div class="muted small">account ${login.account.label}</div>` : null}`;
  }

  if (authenticated === false && login.needed === false) {
    return html`<span class="muted">no</span>
      <div class="muted small">
        ${provider.enabled ? 'not needed on this node' : 'provider disabled'}
      </div>`;
  }

  if (authenticated === false) {
    return html`<${Badge} tone="warn">no<//>`;
  }

  return html`<span class="muted">unknown</span>`;
};

/**
 * One provider row: installed version, login, and the roles it can take.
 *
 * @param {{ provider: any }} props - An entry of GET /providers
 * @returns {Markup} The table row
 */
const ProviderRow = ({ provider }) => {
  const detect = provider.detected ?? {};
  const { roles, problems } = rolesOf(provider);
  // An installed CLI's detail says what is wrong with it, and a local
  // runtime's what it still needs; only why a CLI is missing can wait in a
  // tooltip, since the install hint under the table gives the fix.
  const inline = Boolean(detect.installed || detect.local);

  return html`<tr>
    <th scope="row">${provider.label ?? providerLabel(provider.id)}</th>
    <td>
      ${detect.installed ? html`<${Badge} tone="ok">${detect.version ?? 'yes'}<//>` : html`<${Badge} tone="warn" detail=${inline ? undefined : detect.detail}>not found<//>`}
      ${inline && detect.detail ? html`<div class="muted small">${detect.detail}</div>` : null}
      <${LocalModels} local=${detect.local} />
    </td>
    <td><${LoginBadge} provider=${provider} /></td>
    <td class="small">
      ${roles.join(', ') || DASH}
      ${problems.length > 0 ? html`<div class="muted" title=${problems.join('\n')}>${problems[0]}</div>` : null}
    </td>
  </tr>`;
};

/**
 * The provider table and the install hint for missing CLIs.
 *
 * @param {{ list: any[] }} props - Entries of GET /providers
 * @returns {Markup} The table and hint, or nothing for an empty list
 */
const ProviderTable = ({ list }) => {
  if (list.length === 0) {
    return null;
  }

  const notInstalled = list
    .filter(
      provider =>
        !provider.detected?.installed &&
        INSTALLABLE_AGENTS.includes(provider.id)
    )
    .map(provider => provider.id);
  const missingRuntimes = list
    .filter(
      provider =>
        provider.enabled &&
        provider.detected?.local?.supported &&
        !provider.detected.local.installed
    )
    .map(provider => provider.id);

  return html`<${DataTable}
      caption="Agent CLIs"
      columns=${['Provider', 'Installed', 'Logged in', 'Can be']}
    >
      ${list.map(provider => html`<${ProviderRow} provider=${provider} />`)}
    <//>
    ${
      notInstalled.length > 0
        ? html`<p class="muted small">
            Install the missing CLIs on every node with
            <code>vespiary install agents ${notInstalled.join(',')}</code>.
          </p>`
        : null
    }
    ${
      missingRuntimes.length > 0
        ? html`<p class="muted small">
            To run models on this node's own GPU, install a runtime with
            <code
              >${`vespiary install runtime ${missingRuntimes[0]} --model <model>`}</code
            >.
          </p>`
        : null
    }`;
};

/**
 * Which agent CLIs are installed on this node and whether they are logged in
 * (GET /providers).
 *
 * @returns {Markup} The card
 */
export const ProviderStatus = () => {
  const [refresh, setRefresh] = useState(0);
  const providers = useResource(
    signal =>
      refresh > 0
        ? api.get('/providers?refresh=1', { signal })
        : api.get('/providers', { signal }),
    [refresh]
  );
  const unsupported =
    providers.error instanceof ApiError && providers.error.status === 404;

  const node = providers.data?.node;

  return html`<${Card}
    title=${node ? `Agent CLIs on ${node.name}` : 'Agent CLIs on this node'}
    actions=${html`<${ActionButton} class="small" onClick=${() => setRefresh(refresh + 1)}><${Icon} name="refresh" />Check again<//>`}
  >
    ${
      unsupported
        ? html`<p class="muted small">
            This daemon doesn’t report which CLIs are installed.
          </p>`
        : html`<${ErrorNotice}
            error=${providers.error}
            retry=${providers.reload}
          />`
    }
    ${
      providers.loading
        ? html`<${Loading} label="Detecting installed CLIs…" />`
        : html`<${ProviderTable} list=${providers.data?.providers ?? []} />`
    }
  <//>`;
};
