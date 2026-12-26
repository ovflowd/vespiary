import { api } from '../../lib/api.mjs';
import { KEPT_CREDENTIAL } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { confirmAction } from '../dialog.mjs';
import { InlineCode } from '../markdown.mjs';

/**
 * Removes a channel after a confirmation.
 *
 * @param {any} channel - The channel
 * @returns {Promise<boolean>} False when the user backed out
 */
const removeChannel = async channel => {
  const ok = await confirmAction({
    title: `Remove ${channel.label || channel.id}?`,
    body:
      channel.platform === 'whatsapp'
        ? 'Vespiary disconnects from this channel and forgets its tokens and session.'
        : html`<${InlineCode}
            text=${`Vespiary disconnects from this channel and deletes its credential, ${KEPT_CREDENTIAL}`}
          />`,
    confirmLabel: 'Remove channel',
    danger: true,
  });
  if (ok) {
    await api.del(`/messaging/channels/${encodeURIComponent(channel.id)}`);
    toast('Channel removed.', 'ok');
  }

  return ok;
};

/**
 * Does what a button or a menu entry says, unless it opens a dialog.
 *
 * @param {any} channel - The channel
 * @param {'connect' | 'disconnect' | 'unlink' | 'enable' | 'disable' | 'remove'} action
 * - What to do
 * @returns {Promise<boolean>} False when the user backed out
 */
export const runChannelAction = async (channel, action) => {
  const id = encodeURIComponent(channel.id);
  switch (action) {
    case 'connect':
      await api.post(`/messaging/channels/${id}/connect`, {});
      return true;
    case 'disconnect':
      await api.post(`/messaging/channels/${id}/disconnect`, {});
      return true;
    case 'enable':
    case 'disable':
      await api.patch(`/messaging/channels/${id}`, {
        enabled: action === 'enable',
      });
      return true;
    case 'remove':
      return removeChannel(channel);
    default:
  }

  const ok = await confirmAction({
    title: 'Unlink this WhatsApp number?',
    body: 'Vespiary logs out of WhatsApp and forgets the session. You need to pair again to use it.',
    confirmLabel: 'Unlink',
    danger: true,
  });
  if (ok) {
    await api.post(`/messaging/channels/${id}/logout`, {});
  }

  return ok;
};

/** The names the platforms gave, kept while the dashboard is open. */
const groupNames = /** @type {Map<string, Promise<string | undefined>>} */ (
  new Map()
);

/**
 * The name of a connected channel's group, asked from the platform once.
 *
 * @param {any} channel - The channel
 * @returns {Promise<string | undefined>} The name, undefined when unknown
 */
export const groupName = channel => {
  const key = `${channel.id} ${channel.group}`;
  /** @returns {Promise<string | undefined>} The name, unless it fails */
  const ask = async () => {
    try {
      const { groups } = await api.get(
        `/messaging/channels/${encodeURIComponent(channel.id)}/groups`
      );
      return groups.find(
        (/** @type {any} */ group) => group.id === channel.group
      )?.name;
    } catch {
      groupNames.delete(key);
      return undefined;
    }
  };
  const name = groupNames.get(key) ?? ask();
  groupNames.set(key, name);
  return name;
};

/**
 * Sends the test text to the channel's configured group.
 * @param {string} id - The channel
 * @param {string} text - The message, or blank for the server default
 * @returns {Promise<any>} The outcome reported by the platform
 */
export const sendChannelTest = (id, text) =>
  api.post(`/messaging/channels/${encodeURIComponent(id)}/test`, {
    text: text.trim() || undefined,
  });
