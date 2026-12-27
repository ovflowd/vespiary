import { useState } from 'preact/hooks';

import { needsSignIn, SignInButton } from '../../components/account-status.mjs';
import { ActionMenu } from '../../components/action-menu.mjs';
import {
  AgentDefault,
  AgentSettings,
} from '../../components/agent-default.mjs';
import { ActionButton } from '../../components/buttons/action-button.mjs';
import { CardAction, CardActions } from '../../components/card-actions.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { IntegrationCard } from '../../components/integration-card.mjs';
import { InlineCode } from '../../components/markdown.mjs';
import { ProviderListSetting } from '../../components/model-picker.mjs';
import { RowActions } from '../../components/row-actions.mjs';
import { TermsStatus } from '../../components/terms.mjs';
import { Time } from '../../components/ui/time.mjs';
import { UsageWindows } from '../../components/usage-windows.mjs';
import { api } from '../../lib/api.mjs';
import { KEPT_CREDENTIAL, PLATFORMS } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { integrationStatus, kindInfo } from '../../lib/integration-kinds.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { href } from '../../lib/router.mjs';
import { settingsPath } from '../../lib/settings-search.mjs';
import { TERMS } from '../../lib/terms.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import {
  GROUP_TITLES,
  integrationPath,
  sectionOf,
  sectionPath,
  usersText,
} from './sections.mjs';

/** @import { Markup, Tone, UsageWindow } from '../../types.d.ts' */

/**
 * Runs an integration's own test and says how it went.
 *
 * @param {any} item - The integration
 * @param {() => void} reload - Reloads the list
 * @returns {Promise<void>}
 */
export const runTest = async (item, reload) => {
  try {
    const outcome = await api.post(
      `/integrations/${encodeURIComponent(item.id)}/test`
    );
    toast(`${item.name}: ${outcome.detail}`, outcome.ok ? 'ok' : 'danger');
  } catch (error) {
    toastError(error);
  }

  reload();
};

/**
 * Whether a refusal says the integration is in use by users `--force` can
 * all detach.
 *
 * @param {any} error - The refusal
 * @returns {boolean} True when detaching would let the removal through
 */
const detachable = error =>
  error?.status === 409 &&
  error.details?.code === 'INTEGRATION_IN_USE' &&
  error.details.users.every((/** @type {any} */ user) => user.detachable);

/**
 * Disconnects an integration after a confirmation; when it is in use by
 * users that can be detached, asks again before detaching them.
 *
 * @param {any} item - The integration
 * @param {{ reload: () => void, onRemoved: () => void }} after - Reloads the
 * list after a refusal, and what to do once disconnected
 * @returns {Promise<void>}
 */
const disconnect = async (item, { reload, onRemoved }) => {
  // WhatsApp has only a session, which goes with the channel.
  const kept =
    ['agent', 'chat'].includes(item.group) && item.kind !== 'whatsapp'
      ? `, ${KEPT_CREDENTIAL}`
      : '.';
  const ok = await confirmAction({
    title: `Disconnect ${item.name}?`,
    body:
      item.usedBy > 0
        ? `Still used by ${usersText(item.users)}.`
        : html`<${InlineCode} text=${`This deletes its credential${kept}`} />`,
    confirmLabel: 'Disconnect',
    danger: true,
  });
  if (!ok) {
    return;
  }

  const id = encodeURIComponent(item.id);
  try {
    try {
      await api.del(`/integrations/${id}`);
    } catch (error) {
      if (!detachable(error)) {
        throw error;
      }

      const forced = await confirmAction({
        title: `Detach and disconnect ${item.name}?`,
        body: /** @type {Error} */ (error).message,
        confirmLabel: 'Detach and disconnect',
        danger: true,
      });
      if (!forced) {
        return;
      }

      await api.del(`/integrations/${id}?force=1`);
    }

    toast(`${item.name} disconnected.`, 'ok');
    onRemoved();
  } catch (error) {
    toastError(error);
    reload();
  }
};

/**
 * Disconnect, or for what ships with Vespiary (a local model runtime), the
 * settings that turn it off: it has no record to remove.
 *
 * @param
 * {{ item: any, reload: () => void, onRemoved?: () => void }}
 * props - The integration, a reload, and what to do instead of the reload once
 * it is removed
 * @returns {Markup} The entry of its menu
 */
export const RemoveAction = ({ item, reload, onRemoved = reload }) =>
  item.removable
    ? html`<${ActionButton}
        class="small ghost danger"
        onClick=${() => disconnect(item, { reload, onRemoved })}
        ><${Icon} name="trash" />Disconnect<//
      >`
    : html`<a
        class="button small ghost"
        href=${href(settingsPath('providers', item.ref))}
        ><${Icon} name="settings" />Settings</a
      >`;

/**
 * What an integration is: its kind, then its detail, which an agent account's
 * starts with its provider already.
 *
 * @param {any} item - The integration
 * @returns {string} `GitHub · github.com · token · default`
 */
export const describeIntegration = item => {
  const { label } = kindInfo(item.kind, item.group);

  if (!item.detail) {
    return label;
  }

  return item.detail.startsWith(label)
    ? item.detail
    : `${label} · ${item.detail}`;
};

/**
 * Whether an integration is a chat channel left to pair by a QR code, which
 * its card pairs right there.
 *
 * @param {any} item - The integration
 * @returns {boolean} True for an unpaired WhatsApp channel
 */
export const pairsHere = item =>
  item.group === 'chat' &&
  item.status === 'needs_pairing' &&
  (PLATFORMS.find(platform => platform.id === item.kind)?.pairs ?? false);

/**
 * The step an integration has left, as its card's first action: Pair, or
 * Set up on its own page.
 *
 * @param {{ item: any, onPair: (item: any) => void }} props - The integration
 * and what opens its pairing
 * @returns {Markup} The action, or nothing when no step is left
 */
const NextStep = ({ item, onPair }) => {
  if (pairsHere(item)) {
    return html`<button
      type="button"
      class="small"
      aria-label=${`Pair ${item.name}`}
      onClick=${() => onPair(item)}
    >
      <${Icon} name="qr" />Pair
    </button>`;
  }

  return item.status === 'needs_setup'
    ? html`<a
        class="button small"
        href=${href(integrationPath(item))}
        aria-label=${`Set up ${item.name}`}
        >Set up</a
      >`
    : null;
};

/**
 * @param {any} item - Current integration
 * @returns {boolean} Whether installation requires reviewing terms
 */
export const needsReview = item =>
  !item.acceptance && Object.hasOwn(TERMS, item.kind);

/**
 * An integration's status, or that its terms need a review first.
 *
 * @param {any} item - The integration
 * @returns {{ label: string, tone: Tone, icon?: string }} Words, a tone and
 * an icon
 */
export const itemStatus = item =>
  needsReview(item) && item.status !== 'disabled'
    ? { label: 'Needs terms review', tone: 'warn', icon: 'alert' }
    : integrationStatus(item.status);

/**
 * What uses an integration, and when it was last checked.
 *
 * @param {{ item: any }} props - The integration
 * @returns {Markup} The line
 */
export const UsageLine = ({ item }) =>
  html`<p class="muted small">
    ${item.usedBy > 0 ? `Used by ${usersText(item.users)}` : 'Not in use yet'}
    ${item.checkedAt ? html` · checked <${Time} at=${item.checkedAt} />` : null}
  </p>`;

/**
 * Whether an integration can be signed in now: one with a sign-in that is on
 * and whose current terms are accepted.
 *
 * @param {any} item - The integration
 * @returns {boolean} True to offer it
 */
export const offersSignIn = item =>
  item.signIn && !needsReview(item) && item.status !== 'disabled';

/**
 * Signs an integration in, or in again, once its current terms are accepted.
 * Only an owner signs an agent account in, also one that is disabled, as the
 * Agents table does.
 *
 * @param {{ item: any, onSignIn: (item: any) => void }} props - The
 * integration and what opens its sign-in
 * @returns {Markup} The button, or nothing where there is no sign-in
 */
export const SignInAction = ({ item, onSignIn }) => {
  const offered =
    item.group === 'agent'
      ? isAdmin() && item.signIn && !needsReview(item)
      : offersSignIn(item);

  return offered
    ? html`<${SignInButton}
        account=${item}
        again=${!needsSignIn(item)}
        onLogin=${onSignIn}
      />`
    : null;
};

/**
 * Opens the preferred models of an agent account's provider.
 *
 * @param {{ provider: string }} props - The provider
 * @returns {Markup} The button and its dialog
 */
const ModelsAction = ({ provider }) => {
  const [open, setOpen] = useState(false);

  return html`<${ActionButton}
      class="small"
      opensDialog=${true}
      onClick=${() => setOpen(true)}
      ><${Icon} name="sparkles" />Models<//
    >${open ? html`<${ProviderListSetting} setting="preferredModels" provider=${provider} close=${() => setOpen(false)} />` : null}`;
};

/** Why Test and Manage wait for a terms review. */
const REVIEW_FIRST =
  'Review the current terms before testing or managing this integration.';

/**
 * @typedef {object} ItemProps
 * @property {any} item - The integration
 * @property {UsageWindow[]} [windows] - An agent account's usage windows
 * @property {() => void} reload - Reloads the list
 * @property {(item: any) => void} onSignIn - Opens the integration's sign-in
 * @property {(item: any) => void} [onPair] - Opens a chat channel's pairing
 * @property {() => void} [onRemoved] - Set on the integration's own page:
 * what to do once it is disconnected
 * @property {Markup} [step] - On its own page, the action of the step left
 * @property {Markup} [more] - On its own page, what only its group can do
 */

/**
 * Its own page, a new sign-in and removal, in a menu at the card's gear.
 *
 * @param {Pick<ItemProps, 'item' | 'reload' | 'onSignIn'>} props - The
 * integration and its actions
 * @returns {Markup} The gear and its menu
 */
const Manage = ({ item, onSignIn, reload }) => {
  const label = `Manage ${item.name}`;
  // A local model runtime has no page of its own, only its group's.
  const [path, target] = item.removable
    ? [integrationPath(item), item.name]
    : [sectionPath(sectionOf(item.group)), GROUP_TITLES[item.group]];
  const actions = html` <a class="button small ghost" href=${href(path)}
      ><${Icon} name="link" />Open ${target}</a
    >
    ${
      item.group !== 'agent' &&
      item.signIn &&
      !needsSignIn(item) &&
      item.status !== 'disabled'
        ? html`<button
            type="button"
            class="small ghost"
            onClick=${() => onSignIn(item)}
          >
            <${Icon} name="login" />Sign in again
          </button>`
        : null
    }
    <${RemoveAction} item=${item} reload=${reload} />`;
  return item.group === 'agent' && isAdmin()
    ? html`<${AgentSettings}
        label=${label}
        provider=${item.kind}
        enabled=${item.removable ? undefined : item.status !== 'disabled'}
        reload=${reload}
        >${actions}<//
      >`
    : html`<${ActionMenu} label=${label} icon="settings">${actions}<//>`;
};

/**
 * An integration's actions in a list, the step it has left first. An agent
 * account's sign-in stays in view, another kind's only while it is needed.
 *
 * @param {Omit<ItemProps, 'windows'>} props - The integration and its actions
 * @returns {Markup} The action row
 */
const ItemActions = ({ item, reload, onSignIn, onPair }) => {
  const reason = needsReview(item) ? REVIEW_FIRST : null;

  return html`<${CardActions}
    leading=${
      reason
        ? null
        : html`<${NextStep} item=${item} onPair=${onPair} />
            ${item.group === 'agent' || needsSignIn(item) ? html`<${SignInAction} item=${item} onSignIn=${onSignIn} />` : null}`
    }
  >
    ${reason ? html`<${CardAction} label="Manage" icon="settings" denied=${reason} />` : html`<${Manage} item=${item} onSignIn=${onSignIn} reload=${reload} />`}
    <${CardAction}
      label="Test"
      icon="check"
      denied=${reason}
      onClick=${() => runTest(item, reload)}
    />
  <//>`;
};

/**
 * An integration's actions on its own page, by name as on the other pages.
 *
 * @param {Omit<ItemProps, 'windows'>} props - The integration and its actions
 * @returns {Markup} The action row
 */
const PageActions = ({ item, reload, onSignIn, onRemoved, step, more }) => {
  const reason = needsReview(item) ? REVIEW_FIRST : null;

  return html`<${RowActions}>
    ${reason ? null : step}
    ${item.group === 'agent' && isAdmin() ? html`<${ModelsAction} provider=${item.kind} />` : null}
    ${
      item.group === 'agent' && isAdmin()
        ? html`<${AgentSettings}
            label=${`Change ${item.name} default`}
            provider=${item.kind}
            reload=${reload}
          />`
        : null
    }
    <${ActionButton}
      class="small"
      denied=${reason}
      onClick=${() => runTest(item, reload)}
      >Test<//
    >
    <${SignInAction} item=${item} onSignIn=${onSignIn} />
    ${more}
    <${ActionMenu} label=${`More actions for ${item.name}`}>
      <${RemoveAction} item=${item} reload=${reload} onRemoved=${onRemoved} />
    <//>
  <//>`;
};

/**
 * One integration as a card: its kind, status, what uses it, and its
 * actions. Its detail comes from the server, with commands as code.
 *
 * @param {ItemProps} props - The integration, its usage, and what its actions
 * need
 * @returns {Markup} The card
 */
export const IntegrationItem = ({ item, windows, reload, ...actions }) =>
  html`<${IntegrationCard}
    kind=${item.kind}
    group=${item.group}
    name=${item.name}
    description=${html`<${InlineCode} text=${describeIntegration(item)} />`}
    status=${itemStatus(item)}
  >
    ${windows?.length ? html`<${UsageWindows} windows=${windows} />` : null}
    <${UsageLine} item=${item} />
    ${item.group === 'agent' && html`<${AgentDefault} provider=${item.kind} />`}
    <${TermsStatus} item=${item} reload=${reload} />
    <${actions.onRemoved ? PageActions : ItemActions}
      item=${item}
      reload=${reload}
      ...${actions}
    />
  <//>`;
