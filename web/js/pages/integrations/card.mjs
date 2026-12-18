import { ActionButton } from '../../components/buttons.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { IntegrationCard } from '../../components/integration-card.mjs';
import { Time } from '../../components/ui.mjs';
import { UsageWindows } from '../../components/usage-windows.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { integrationStatus, kindInfo } from '../../lib/integration-kinds.mjs';
import { href } from '../../lib/router.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { sectionOf, sectionPath, usersText } from './sections.mjs';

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
        ? `It is used by ${usersText(item.users)}.`
        : 'Its credential is deleted.',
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
const RemoveAction = ({ item, reload }) =>
  item.removable
    ? html`<${ActionButton}
        class="small danger"
        onClick=${() => disconnect(item, reload)}
        >Disconnect<//
      >`
    : html`<a
        class="button small"
        href=${href('/settings/providers')}
        title=${`Turn it off with providers.${item.ref}.enabled`}
        >Settings</a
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
 * @typedef {object} ItemProps
 * @property {any} item - The integration
 * @property {UsageWindow[]} [windows] - An agent account's usage windows
 * @property {() => void} reload - Reloads the list
 * @property {(item: any) => void} onSignIn - Opens the integration's sign-in
 */

/**
 * One integration as a card: its kind, status, what uses it, and its
 * actions.
 *
 * @param {ItemProps} props - The integration, its usage, a reload and the
 * sign-in
 * @returns {Markup} The card
 */
export const IntegrationItem = ({ item, windows, reload, onSignIn }) => {
  const manage = sectionPath(sectionOf(item.group));

  return html`<${IntegrationCard}
    kind=${item.kind}
    group=${item.group}
    name=${item.name}
    description=${describeIntegration(item)}
    tags=${[kindInfo(item.kind, item.group).tag]}
    status=${integrationStatus(item.status)}
  >
    ${windows?.length ? html`<${UsageWindows} windows=${windows} />` : null}
    <p class="muted small">
      ${item.usedBy > 0 ? `Used by ${usersText(item.users)}` : 'Not used by anything yet'}
      ${item.checkedAt ? html` · checked <${Time} at=${item.checkedAt} />` : null}
    </p>
    <div class="row integration-actions">
      ${
        item.signIn
          ? html`<button
              type="button"
              class="small"
              onClick=${() => onSignIn(item)}
            >
              Sign in
            </button>`
          : null
      }
      <${ActionButton} class="small" onClick=${() => runTest(item, reload)}
        >Test<//
      >
      <a class="button small" href=${href(manage)}>Manage</a>
      <${RemoveAction} item=${item} reload=${reload} />
    </div>
  <//>`;
};
