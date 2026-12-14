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
 * Whether a CLI is logged in, when the daemon can tell.
 *
 * @param {{ authenticated: boolean | undefined }} props - The detection result
 * @returns {Markup} A badge, or "unknown"
 */
const LoginBadge = ({ authenticated }) => {
  if (authenticated === true) {
    return html`<${Badge} tone="ok">yes<//>`;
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

  return html`<tr>
    <th scope="row">${provider.label ?? providerLabel(provider.id)}</th>
    <td>
      ${detect.installed ? html`<${Badge} tone="ok">${detect.version ?? 'yes'}<//>` : html`<${Badge} tone="warn">not found<//>`}
      ${detect.detail ? html`<div class="muted small">${detect.detail}</div>` : null}
    </td>
    <td><${LoginBadge} authenticated=${detect.authenticated} /></td>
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

  return html`<${Card}
    title="Agent CLIs on this node"
    actions=${html`<${ActionButton} class="small" onClick=${() => setRefresh(refresh + 1)}><${Icon} name="refresh" />Check again<//>`}
  >
    ${
      unsupported
        ? html`<p class="muted small">
            This daemon does not report CLI detection.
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
