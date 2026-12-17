import { ActionButton } from '../../components/buttons.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Badge, Time } from '../../components/ui.mjs';
import { UsageWindows } from '../../components/usage-windows.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { sectionOf, sectionPath, usersText } from './sections.mjs';

/** @import { Markup, Tone, UsageWindow } from '../../types.d.ts' */

const STATUS_TONES = /** @type {Record<string, Tone>} */ ({
  ok: 'ok',
  failing: 'danger',
  untested: 'warn',
  disabled: 'neutral',
});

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
 * @typedef {object} CardProps
 * @property {any} item - The integration
 * @property {UsageWindow[]} [windows] - An agent account's usage windows
 * @property {() => void} reload - Reloads the list
 * @property {(item: any) => void} onSignIn - Opens the integration's sign-in
 */

/**
 * One integration: its kind, status, what uses it, and its actions.
 *
 * @param {CardProps} props - The integration, its usage, a reload and the
 * sign-in
 * @returns {Markup} The card
 */
export const IntegrationCard = ({ item, windows, reload, onSignIn }) => {
  const headingId = `integration-${item.id.replaceAll(/[^\w-]/g, '-')}`;
  const manage = sectionPath(sectionOf(item.group));

  return html`<article class="card stack" aria-labelledby=${headingId}>
    <div class="row between">
      <div>
        <h3 id=${headingId}>${item.name}</h3>
        <span class="muted small">${item.kind} · <code>${item.id}</code></span>
      </div>
      <${Badge} tone=${STATUS_TONES[item.status] ?? 'neutral'}
        >${item.status}<//
      >
    </div>
    ${item.detail ? html`<p class="muted small">${item.detail}</p>` : null}
    ${windows?.length ? html`<${UsageWindows} windows=${windows} />` : null}
    <p class="small">
      ${item.usedBy > 0 ? `Used by ${usersText(item.users)}` : 'Not used by anything yet'}
      ${item.checkedAt ? html` · checked <${Time} at=${item.checkedAt} />` : null}
    </p>
    <div class="row">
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
  </article>`;
};
