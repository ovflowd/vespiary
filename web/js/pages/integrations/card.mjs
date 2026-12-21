import { useState } from 'preact/hooks';

import { needsSignIn } from '../../components/account-status.mjs';
import { ActionButton } from '../../components/buttons.mjs';
import { confirmAction, Modal } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { IntegrationCard } from '../../components/integration-card.mjs';
import { InlineCode } from '../../components/markdown.mjs';
import { PreferredModels } from '../../components/model-picker.mjs';
import { TermsStatus } from '../../components/terms.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import { Time } from '../../components/ui.mjs';
import { UsageWindows } from '../../components/usage-windows.mjs';
import { api } from '../../lib/api.mjs';
import { PLATFORMS } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { integrationStatus, kindInfo } from '../../lib/integration-kinds.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { href } from '../../lib/router.mjs';
import { settingsPath } from '../../lib/settings-search.mjs';
import { TERMS } from '../../lib/terms.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import {
  GROUP_TITLES,
  sectionOf,
  sectionPath,
  usersText,
} from './sections.mjs';

/** @import { Markup, UsageWindow } from '../../types.d.ts' */

/**
 * Runs an integration's own test and says how it went.
 *
 * @param {any} item - The integration
 * @param {() => void} reload - Reloads the list
 * @returns {Promise<void>}
 */
const runTest = async (item, reload) => {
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
 * @param {() => void} reload - Reloads the list
 * @returns {Promise<void>}
 */
const disconnect = async (item, reload) => {
  const ok = await confirmAction({
    title: `Disconnect ${item.name}?`,
    body:
      item.usedBy > 0
        ? `Still used by ${usersText(item.users)}.`
        : 'This deletes its credential.',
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
  } catch (error) {
    toastError(error);
  }

  reload();
};

/**
 * Disconnect, or for what ships with Vespiary (a local model runtime), the
 * settings that turn it off: it has no record to remove.
 *
 * @param {{ item: any, reload: () => void }} props - The integration and a
 * reload
 * @returns {Markup} The action
 */
export const RemoveAction = ({ item, reload }) =>
  item.removable
    ? html`<${ActionButton}
        class="small danger"
        onClick=${() => disconnect(item, reload)}
        ><${Icon} name="trash" />Disconnect<//
      >`
    : html`<${Tooltip}
        content=${`Turn it off with providers.${item.ref}.enabled`}
        toggleOnClick=${false}
        ><a
          class="button small"
          href=${href(settingsPath('providers', item.ref))}
          ><${Icon} name="settings" />Settings</a
        ><//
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
 * Set up in its section.
 *
 * @param {{ item: any, manage: string, onPair: (item: any) => void }} props
 * The integration, its section's path, and what opens its pairing
 * @returns {Markup} The action, or nothing when no step is left
 */
const NextStep = ({ item, manage, onPair }) => {
  if (pairsHere(item)) {
    return html`<button
      type="button"
      class="small primary"
      aria-label=${`Pair ${item.name}`}
      onClick=${() => onPair(item)}
    >
      <${Icon} name="qr" />Pair
    </button>`;
  }

  return item.status === 'needs_setup'
    ? html`<a
        class="button small primary"
        href=${href(manage)}
        aria-label=${`Set up ${item.name}`}
        >Set up</a
      >`
    : null;
};

/**
 * @param {any} item - Current integration
 */
export const needsReview = item =>
  !item.acceptance && Object.hasOwn(TERMS, item.kind);

/**
 * @typedef {object} ItemProps
 * @property {any} item - The integration
 * @property {UsageWindow[]} [windows] - An agent account's usage windows
 * @property {() => void} reload - Reloads the list
 * @property {(item: any) => void} onSignIn - Opens the integration's sign-in
 * @property {(item: any) => void} onPair - Opens a chat channel's pairing
 */

/**
 * Keep optional credential changes and removal off the card face.
 * @param {Omit<ItemProps,'onPair'|'windows'> & {children:Markup}} props - Integration and actions
 * @returns {Markup} Manage button and dialog
 */
const Manage = ({ item, onSignIn, reload, children }) => {
  const [open, setOpen] = useState(false);
  return html`<button
      type="button"
      class="small"
      onClick=${() => setOpen(true)}
    >
      ${children}
    </button>
    <${Modal}
      open=${open}
      title=${`Manage ${item.name}`}
      onClose=${() => setOpen(false)}
    >
      <div class="row">
        <a
          class="button small"
          href=${href(sectionPath(sectionOf(item.group)))}
          onClick=${() => setOpen(false)}
          >Open ${GROUP_TITLES[item.group]}</a
        >
        ${
          item.signIn && !needsSignIn(item) && item.status !== 'disabled'
            ? html`<button
                type="button"
                class="small"
                onClick=${() => {
                  setOpen(false);
                  onSignIn(item);
                }}
              >
                Sign in again
              </button>`
            : null
        }
        <${RemoveAction} item=${item} reload=${reload} />
      </div>
    <//>`;
};

/**
 * One integration as a card: its kind, status, what uses it, and its
 * actions, the step it has left first. Its detail comes from the server, with
 * commands as code.
 *
 * @param {ItemProps} props - The integration, its usage, a reload, the
 * sign-in and the pairing
 * @returns {Markup} The card
 */
export const IntegrationItem = ({
  item,
  windows,
  reload,
  onSignIn,
  onPair,
}) => {
  const manage = sectionPath(sectionOf(item.group));
  const blocked = needsReview(item);
  const reason = blocked
    ? 'Review the current terms before testing or managing this integration.'
    : null;

  return html`<${IntegrationCard}
    kind=${item.kind}
    group=${item.group}
    name=${item.name}
    description=${html`<${InlineCode} text=${describeIntegration(item)} />`}
    tags=${[kindInfo(item.kind, item.group).tag]}
    status=${blocked && item.status !== 'disabled' ? { label: 'Needs terms review', tone: 'warn', icon: 'alert' } : integrationStatus(item.status)}
  >
    ${windows?.length ? html`<${UsageWindows} windows=${windows} />` : null}
    <p class="muted small">
      ${item.usedBy > 0 ? `Used by ${usersText(item.users)}` : 'Not in use yet'}
      ${item.checkedAt ? html` · checked <${Time} at=${item.checkedAt} />` : null}
    </p>
    <${TermsStatus} item=${item} reload=${reload} />
    <div class="row integration-actions">
      ${blocked ? null : html`<${NextStep} item=${item} manage=${manage} onPair=${onPair} />`}
      ${
        !blocked && needsSignIn(item)
          ? html`<button
              type="button"
              class="small"
              onClick=${() => onSignIn(item)}
            >
              <${Icon} name="login" />Sign in
            </button>`
          : null
      }
      <${ActionButton}
        class="small"
        denied=${reason}
        onClick=${() => runTest(item, reload)}
        >Test<//
      >
      ${blocked ? html`<${ActionButton} class="small" denied=${reason}><${Icon} name="settings" />Manage<//>` : html`<${Manage} item=${item} onSignIn=${onSignIn} reload=${reload}>Manage<//>`}
      ${item.group === 'agent' && isAdmin() ? html`<${PreferredModels} provider=${item.kind} />` : null}
    </div>
  <//>`;
};
