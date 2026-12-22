import { ActionButton } from '../../components/buttons.mjs';
import { GitGrantsPanel } from '../../components/git-grants-panel.mjs';
import { Icon } from '../../components/icons.mjs';
import { IntegrationIcon } from '../../components/integration-icon.mjs';
import { ItemCard } from '../../components/item-card.mjs';
import { GitLoginTool } from '../../components/login-tool.mjs';
import { Badge, Time } from '../../components/ui.mjs';
import { html } from '../../lib/html.mjs';
import { accountIcon } from '../projects/sources.mjs';
import { CheckBadge } from './shared.mjs';

/** @import { Markup } from '../../types.d.ts' */

const METHODS = /** @type {Record<string, string>} */ ({
  'github-app': 'GitHub App',
  token: 'token',
  oauth: 'device code (own app)',
  ssh: 'SSH key',
  cli: 'device code',
});

/**
 * Who an account signs in as: the username it was given, else the login its
 * last test found.
 *
 * @param {any} account - The account
 * @returns {string | null} The login, without `@`
 */
const accountLogin = account =>
  account.connection?.inspection.login ??
  account.username ??
  account.lastCheck?.login ??
  null;

/**
 * A round mark with the first letter of a login or label: the host's own
 * avatar would be an image from another site, which the dashboard does not
 * load.
 *
 * @param {{ name: string }} props - The login or label
 * @returns {Markup} The mark, hidden from assistive tech
 */
const Avatar = ({ name }) =>
  html`<span class="avatar" aria-hidden="true"
    >${name.slice(0, 1).toUpperCase()}</span
  >`;

/**
 * One git account as a card: its login and host, how it signs in, whether
 * it is its host's default, its last test and expiry, and its buttons.
 *
 * @param
 * {{ account: any, onTest: (account: any) => Promise<void>, onRemove: (account: any) => Promise<void>, onVerify?:()=>Promise<void>, onEdit?:()=>void }}
 * props - The account, and its test and remove actions
 * @returns {Markup} The card
 */
export const AccountCard = ({
  account,
  onTest,
  onRemove,
  onVerify,
  onEdit,
}) => {
  const login = accountLogin(account);

  return html`<${ItemCard}
    class="account-card"
    title=${html`<span
      id=${`git-accounts-${account.id}`}
      tabindex="-1"
      class="with-icon"
      ><${Avatar} name=${login ?? account.label} />${account.label}</span
    >`}
    subtitle=${login ? `@${login}` : undefined}
    aside=${html`<${CheckBadge} check=${account.lastCheck} />`}
  >
    <div class="row">
      <span class="with-icon small"
        ><${IntegrationIcon}
          kind=${accountIcon(account)}
          size="small"
        />${account.host}</span
      >
      <span class="muted small"
        >${METHODS[account.method] ?? account.method}</span
      >
      ${account.isDefault ? html`<${Badge} tone="info" plain=${true}>Default for ${account.host}<//>` : null}
    </div>
    ${account.connection && onVerify && onEdit ? html`<${GitGrantsPanel} account=${account} onVerify=${onVerify} onEdit=${onEdit} />` : null}
    <${GitLoginTool} method=${account.method} hostType=${account.hostType} />
    ${account.expiresAt ? html`<p class="muted small">Expires <${Time} at=${account.expiresAt} /></p>` : null}
    <div class="row control-row end">
      ${!account.connection && onVerify && account.hostType !== 'generic' && ['token', 'oauth', 'github-app'].includes(account.method) ? html`<${ActionButton} class="small" onClick=${onVerify}>Inspect grants<//>` : null}
      <${ActionButton} class="small" onClick=${() => onTest(account)}>Test<//>
      <${ActionButton}
        class="small danger"
        label=${`Remove ${account.label}`}
        onClick=${() => onRemove(account)}
        ><${Icon} name="trash" />Remove<//
      >
    </div>
  <//>`;
};
