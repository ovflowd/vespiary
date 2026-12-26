import { useState } from 'preact/hooks';

import { api, ApiError } from '../lib/api.mjs';
import { INSTALLABLE_AGENTS } from '../lib/constants.mjs';
import { DASH, providerLabel, sentenceCase } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { hostsSuffix, useNodes } from '../lib/provider-hosts.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { AgentSettings } from './agent-default.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { CopyCommand } from './buttons/copy-command.mjs';
import { countWords } from './count-label.mjs';
import { Icon } from './icons.mjs';
import { installation } from './login-tool.mjs';
import { ProviderListSetting } from './model-picker.mjs';
import { ActionsCell } from './row-actions.mjs';
import { RowCards } from './row-cards.mjs';
import { Badge } from './ui/badge.mjs';
import { Card } from './ui/card.mjs';
import { ACTIONS_COLUMN } from './ui/data-table.mjs';
import { ErrorNotice } from './ui/error-notice.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * The roles a provider can take, and those it could take but not here, with
 * why not.
 *
 * @param {any} provider - An entry of GET /providers
 * @returns {{ roles: string[], blocked: { role: string, why: string }[] }}
 * Roles it can take, and the others with the reason
 */
const rolesOf = provider => {
  const blocked = provider.roles ?? {};
  const capable = provider.capabilities ?? {};
  const roles = [
    !blocked.orchestrator && capable.orchestrator && 'orchestrator',
    !blocked.swarm && capable.swarm && 'swarm worker',
    !blocked.research && 'research',
  ].filter(role => typeof role === 'string');

  return {
    roles,
    blocked: [
      { role: 'orchestrator', why: blocked.orchestrator },
      { role: 'swarm worker', why: blocked.swarm },
    ].filter(entry => Boolean(entry.why)),
  };
};

/**
 * The commands that install what a provider is missing on this node: its
 * CLI, or a local runtime and OpenCode, which runs it.
 *
 * @param {any} provider - An entry of GET /providers
 * @param {boolean} [opencodeMissing] - Whether OpenCode is missing here, as
 * its own entry says
 * @returns {string[]} The commands, none when nothing is missing or nothing
 * can install it here
 */
export const installCommands = (provider, opencodeMissing = false) => {
  const detect = provider.detected ?? {};
  if (detect.installed) {
    return [];
  }

  const local = detect.local;
  if (!local) {
    return INSTALLABLE_AGENTS.includes(provider.id)
      ? [`vespiary install agents ${provider.id}`]
      : [];
  }

  if (!local.supported) {
    return [];
  }

  return [
    !local.installed && `vespiary install runtime ${provider.id}`,
    // Both installed would make the provider installed, so OpenCode is not.
    (local.installed || opencodeMissing) && 'vespiary install agents opencode',
  ].filter(command => typeof command === 'string');
};

/**
 * Whether a provider is installed here, as a badge whose tooltip has the
 * detail, with a button that copies the install command when one helps.
 *
 * @param {{ provider: any, opencodeMissing?: boolean }} props - An entry of
 * GET /providers, and whether OpenCode is missing here
 * @returns {Markup} The badge, and the copy button
 */
export const InstalledBadge = ({ provider, opencodeMissing }) => {
  const detect = provider.detected ?? {};
  const label = provider.label ?? providerLabel(provider.id);

  if (detect.installed) {
    const tone = detect.local?.modelPulled === false ? 'warn' : 'ok';

    return html`<${Badge} tone=${tone} detail=${detect.detail}
      >${detect.version ?? 'Yes'}<//
    >`;
  }

  if (detect.local && !detect.local.supported) {
    return html`<${Badge} detail=${detect.detail}>Unsupported<//>`;
  }

  const command = installCommands(provider, opencodeMissing).join(' && ');

  return html`<span class="nowrap"
    ><${Badge} tone="warn" detail=${detect.detail}
      >${detect.local?.installed ? 'Needs OpenCode' : 'Not found'}<//
    >${
      command
        ? html`<${CopyCommand}
            command=${command}
            name=${`Copy the install command for ${label}`}
          />`
        : null
    }</span
  >`;
};

/**
 * A local model runtime has no login: whether its server answers stands in.
 *
 * @param {{ local: any }} props - `detected.local` of the provider
 * @returns {Markup} A badge
 */
const ServerBadge = ({ local }) => {
  if (local.running) {
    return html`<${Badge} tone="ok" detail="No login needed">Server up<//>`;
  }

  if (local.refused) {
    return html`<${Badge} tone="warn" detail=${local.refused}
      >Server not used<//
    >`;
  }

  return local.installed
    ? html`<${Badge} tone="warn" detail=${`Nothing answers at ${local.url}`}
        >Server down<//
      >`
    : html`<span class="muted">No login needed</span>`;
};

/**
 * The models a local runtime has, as a badge that lists them in its tooltip.
 *
 * @param {{ local: any }} props - `detected.local` of the provider
 * @returns {Markup} The badge, or nothing without models
 */
const LocalModels = ({ local }) => {
  if (!local?.running || local.models.length === 0) {
    return null;
  }

  const names = local.models.map((/** @type {any} */ model) => model.name);

  return html`<${Badge} plain=${true} detail=${names.join(', ')}
    >${names.length} ${countWords(names.length, 'model')}<//
  >`;
};

/**
 * Whether a CLI is logged in on this node, when the daemon can tell: through
 * its default home or an enabled account. A missing login this node does not
 * need (it runs none of the provider's jobs, and does not use it as
 * orchestrator) is not a warning.
 *
 * @param {{ provider: any }} props - An entry of GET /providers
 * @returns {Markup} A badge, or "Unknown"
 */
export const LoginBadge = ({ provider }) => {
  const local = provider.detected?.local;
  if (local) {
    return html`<${ServerBadge} local=${local} />`;
  }

  const authenticated = provider.detected?.authenticated;
  const login = provider.login ?? {};

  if (authenticated === true) {
    return html`<${Badge}
      tone="ok"
      detail=${login.account ? `Through the account ${login.account.label}` : undefined}
      >Yes<//
    >`;
  }

  if (authenticated === false && login.needed === false) {
    return provider.enabled
      ? html`<${Badge}
          detail="Not logged in. This node runs none of its jobs and doesn’t use it as orchestrator, so it needs no login."
          >Not needed<//
        >`
      : html`<${Badge} detail="Not logged in.">Disabled<//>`;
  }

  if (authenticated === false) {
    return html`<${Badge} tone="warn">No<//>`;
  }

  return html`<span class="muted">Unknown</span>`;
};

/**
 * One provider row: installed version, login, and the roles it can take.
 *
 * @param {{ provider: any, opencodeMissing: boolean, where: string, reload:()=>void }} props
 * - An entry of GET /providers, whether OpenCode is missing here, and where
 * it runs when only some nodes can
 * @returns {Markup} The table row
 */
const ProviderRow = ({ provider, opencodeMissing, where, reload }) => {
  const { roles, blocked } = rolesOf(provider);
  const [editing, setEditing] = useState(false);

  return html`<tr>
    <th scope="row">${provider.label ?? providerLabel(provider.id)}${where}</th>
    <td class="row-state">
      <span class="provider-install-status">
        <${InstalledBadge}
          provider=${provider}
          opencodeMissing=${opencodeMissing}
        />
      </span>
      <${LocalModels} local=${provider.detected?.local} />
    </td>
    <td data-label="Logged in"><${LoginBadge} provider=${provider} /></td>
    <td data-label="Can be">
      ${
        provider.enabled === false
          ? html`<${Badge}>Disabled<//>`
          : html` ${roles.length > 0 ? html`<span class="small">${sentenceCase(roles.join(', '))}</span> ` : null}
            ${blocked.map(entry => html`<${Badge} plain=${true} detail=${entry.why}>No ${entry.role}<//>`)}
            ${roles.length === 0 && blocked.length === 0 ? DASH : null}`
      }
    </td>
    <${ActionsCell}>
      ${
        isAdmin() &&
        html`<${AgentSettings}
          label=${`Manage ${provider.label ?? providerLabel(provider.id)}`}
          provider=${provider.id}
          enabled=${['mlx', 'ollama'].includes(provider.id) ? provider.enabled : undefined}
          reload=${reload}
        />`
      }
      ${
        provider.id === 'grok' && isAdmin()
          ? html`<${ActionButton}
                class="small"
                opensDialog
                onClick=${() => setEditing(true)}
                >Allowed commands<//
              >
              ${editing ? html`<${ProviderListSetting} provider="grok" setting="allowRules" close=${() => setEditing(false)} />` : null}`
          : null
      }
    <//>
  </tr>`;
};

/**
 * The provider table includes disabled and unsupported local runtimes.
 *
 * @param {{ busy?:boolean, list: any[], reload?:()=>void, nodes?: any[] | null }} props - Entries of GET
 * /providers, and the cluster's nodes, null while unknown
 * @returns {Markup} The table and hint, or nothing for an empty list
 */
export const ProviderTable = ({
  busy,
  list,
  nodes = null,
  reload = () => {},
}) => {
  if (!busy && list.length === 0) {
    return null;
  }

  const notInstalled = list
    .filter(
      provider =>
        !provider.detected?.installed &&
        INSTALLABLE_AGENTS.includes(provider.id)
    )
    .map(provider => provider.id);
  const opencode = list.find(provider => provider.id === 'opencode');
  const opencodeMissing = Boolean(opencode && !opencode.detected?.installed);
  const missingRuntimes = list
    .filter(
      provider =>
        provider.enabled &&
        provider.detected?.local?.supported &&
        !provider.detected.local.installed
    )
    .map(provider => provider.id);

  return html`<${RowCards}
      busy=${busy}
      caption="Agent CLIs"
      columns=${['Provider', 'Installed', 'Logged in', 'Can be', ACTIONS_COLUMN]}
    >
      ${list.map(provider => html`<${ProviderRow} reload=${reload} provider=${provider} opencodeMissing=${opencodeMissing} where=${hostsSuffix(provider.id, nodes)} />`)}
    <//>
    ${
      notInstalled.length > 0
        ? html`<p class="muted small">
            Missing CLIs, on every node:
            <code>vespiary install agents ${notInstalled.join(',')}</code>
          </p>`
        : null
    }
    ${
      missingRuntimes.length > 0
        ? html`<p class="muted small">
            To run models on this node’s GPU:
            <code
              >${`vespiary install runtime ${missingRuntimes[0]} --model <model>`}</code
            >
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
    [refresh, installation.value]
  );
  const unsupported =
    providers.error instanceof ApiError && providers.error.status === 404;

  const node = providers.data?.node;
  const nodes = useNodes();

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
    <${ProviderTable}
      reload=${providers.reload}
      busy=${providers.loading}
      list=${providers.data?.providers ?? []}
      nodes=${nodes}
    />
  <//>`;
};
