import { ActionMenu } from '../../components/action-menu.mjs';
import { ActionButton } from '../../components/buttons/action-button.mjs';
import { GitGrantsPanel } from '../../components/git-grants-panel.mjs';
import { Icon } from '../../components/icons.mjs';
import { IntegrationIcon } from '../../components/integration-icon.mjs';
import { ItemCard } from '../../components/item-card.mjs';
import { GitLoginTool } from '../../components/login-tool.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { Time } from '../../components/ui/time.mjs';
import { html } from '../../lib/html.mjs';
import { accountIcon } from '../../lib/project-sources.mjs';
import { href } from '../../lib/router.mjs';
import { CheckBadge } from './shared.mjs';

/** @import { Markup, Tone } from '../../types.d.ts' */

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
 * An account's label, which leads from a list to the account's own page.
 *
 * @param {{ text: string, page?: string }} props - The label and the path of
 * the page
 * @returns {Markup} The label
 */
const Label = ({ text, page }) =>
  page ? html`<a href=${href(page)}>${text}</a>` : text;

/**
 * An account's test as a button, everything else in its menu.
 *
 * @param
 * {{ account: any, onTest: (account: any) => Promise<void>, onRemove?: (account: any) => Promise<void>, onVerify?:()=>Promise<void>, actions?: Markup, menu?: Markup }}
 * props - The account, its actions, and what its own page shows beside its
 * test and in place of Remove
 * @returns {Markup} The buttons
 */
const AccountActions = ({
  account,
  onTest,
  onRemove,
  onVerify,
  actions,
  menu,
}) => {
  const inspects = onVerify && canVerify(account);

  return html`<div class="row control-row end">
    <${ActionButton}
      class="small icon ghost"
      label=${`Test ${account.label}`}
      onClick=${() => onTest(account)}
      ><${Icon} name="check"
    /><//>
    ${actions}
    <${ActionMenu} label=${`More actions for ${account.label}`}>
      ${
        inspects &&
        html`<${ActionButton} class="small ghost" onClick=${onVerify}
          ><${Icon} name="key" />Inspect grants<//
        >`
      }
      ${
        menu ??
        html`<${ActionButton}
          class="small ghost danger"
          onClick=${() => onRemove?.(account)}
          ><${Icon} name="trash" />Remove<//
        >`
      }
    <//>
  </div>`;
};

/**
 * One git account as a card: its login and host, how it signs in, whether
 * it is its host's default, its last test and expiry, and its buttons.
 *
 * @param
 * {{ account: any, page?: string, check?: Markup, onTest: (account: any) => Promise<void>, onRemove?: (account: any) => Promise<void>, onVerify?:()=>Promise<void>, onEdit?:()=>void, onToggleCiWrite?:()=>Promise<void>, status?: { label: string, tone: Tone, icon?: string, detail?: string }, actions?: Markup, menu?: Markup, children?: Markup }}
 * props - The account, the path of its own page for a list to link, its
 * selection control, its test and remove actions, and what its own page shows
 * in place of the last test, beside its test, in its menu in place of Remove,
 * and above the buttons
 * @returns {Markup} The card
 */
export const AccountCard = ({
  account,
  page,
  check,
  onTest,
  onRemove,
  onVerify,
  onEdit,
  onToggleCiWrite,
  status,
  actions,
  menu,
  children,
}) => {
  const login = accountLogin(account);

  return html`<${ItemCard}
    class="account-card name-line"
    title=${html`<span
      id=${`git-accounts-${account.id}`}
      tabindex="-1"
      class="with-icon"
      >${check}<${Avatar} name=${login ?? account.label} /><${Label}
        text=${account.label}
        page=${page}
    /></span>`}
    subtitle=${login ? `@${login}` : undefined}
    aside=${status ? html`<${Badge} tone=${status.tone} icon=${status.icon} detail=${status.detail}>${status.label}<//>` : html`<${CheckBadge} connection check=${account.lastCheck} />`}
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
    ${account.connection && onVerify && onEdit ? html`<${GitGrantsPanel} account=${account} onVerify=${onVerify} onEdit=${onEdit} onToggleCiWrite=${onToggleCiWrite} />` : null}
    <${GitLoginTool} method=${account.method} hostType=${account.hostType} />
    ${account.expiresAt ? html`<p class="muted small">Expires <${Time} at=${account.expiresAt} /></p>` : null}
    ${children}
    <${AccountActions}
      account=${account}
      onTest=${onTest}
      onRemove=${onRemove}
      onVerify=${onVerify}
      actions=${actions}
      menu=${menu}
    />
  <//>`;
};

/** @param {any} account - Git account
 * @returns {boolean} Whether the account supports grant verification */
export const canVerify = account =>
  !account.connection &&
  account.hostType !== 'generic' &&
  ['token', 'oauth', 'github-app'].includes(account.method);
