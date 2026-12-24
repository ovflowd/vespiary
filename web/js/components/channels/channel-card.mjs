import { useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { channelActions } from '../../lib/channel-actions.mjs';
import { KEPT_CREDENTIAL } from '../../lib/constants.mjs';
import { platformLabel } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { ActionMenu } from '../action-menu.mjs';
import { ActionButton } from '../buttons.mjs';
import { confirmAction, DialogActions, Modal } from '../dialog.mjs';
import { Icon } from '../icons.mjs';
import { ItemCard } from '../item-card.mjs';
import { Entry, KeyValues } from '../key-values.mjs';
import { MarkdownField } from '../markdown-field.mjs';
import { InlineCode } from '../markdown.mjs';
import { Tooltip } from '../tooltip.mjs';
import { StateBadge, Time } from '../ui.mjs';
import { useChannelDraft } from './channel-form.mjs';
import { GroupPicker } from './group-picker.mjs';
import { PairingPanel } from './pairing-panel.mjs';

/**
 * @import {
 *   ChannelAction,
 *   ChannelActions,
 *   ChannelButton,
 *   Markup,
 * } from '../../types.d.ts'
 */

/** @typedef {null | 'pair' | 'groups' | 'test'} ChannelDialog */

/**
 * Whether an action opens one of the card's dialogs instead of calling the
 * API.
 *
 * @param {ChannelAction} action - The action
 * @returns {action is 'pair' | 'groups' | 'test'} True for pair, pick a group
 * and test message
 */
const opensDialog = action =>
  action === 'pair' || action === 'groups' || action === 'test';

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
const runChannelAction = async (channel, action) => {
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

/**
 * What a channel does, as a list.
 *
 * @param {any} channel - The channel
 * @returns {string} e.g. `progress, commands`, or `nothing`
 */
const duties = channel =>
  [
    channel.progress && 'progress',
    channel.commands && 'commands',
    channel.dm && 'DMs',
  ]
    .filter(Boolean)
    .join(', ') || 'nothing';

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
const groupName = channel => {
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
 * The group a channel posts in, by its name with the platform's id in the
 * tooltip. Only a connected channel can ask for the name, so otherwise it
 * says that one is picked.
 *
 * @param {{ channel: any }} props - The channel
 * @returns {Markup} The group
 */
const Group = ({ channel }) => {
  const { group, status } = channel;
  const { data: name } = useResource(
    async () => (group && status === 'connected' ? groupName(channel) : null),
    [channel.id, group, status]
  );
  if (!group) {
    return html`<span class="muted">Not picked yet</span>`;
  }

  return html`<${Tooltip} content=${`Id: ${group}`}
    ><span tabindex="0">${name && name !== group ? name : 'Picked'}</span><//
  >`;
};

/**
 * Account, group and duties of a channel.
 *
 * @param {{ channel: any }} props - The channel
 * @returns {Markup} The key-value list
 */
const ChannelDetails = ({ channel }) =>
  html`<${KeyValues} small=${true}>
    ${channel.account ? html`<${Entry} term="Account">${channel.account}<//>` : null}
    <${Entry} term="Group"><${Group} channel=${channel} /><//>
    <${Entry} term="Does">${duties(channel)}<//>
    ${channel.since ? html`<${Entry} term="Since"><${Time} at=${channel.since} /><//>` : null}
  <//>`;

/** The icon of each channel action. */
const ACTION_ICONS = /** @type {Record<string, string>} */ ({
  pair: 'qr',
  connect: 'link',
  edit: 'edit',
  enable: 'play',
  test: 'send',
  groups: 'people',
  disconnect: 'stop',
  unlink: 'logout',
});

/**
 * The action a card shows as a button, and those that go into its menu.
 *
 * @param {ChannelActions} actions - What the state allows
 * @returns {[ChannelButton | null, ChannelButton[]]} The button and the rest
 */
const split = ({ next, more }) => {
  if (next) {
    return [next, more];
  }

  return more[0]?.action === 'test' ? [more[0], more.slice(1)] : [null, more];
};

/**
 * What a button of a channel card does.
 *
 * @param
 * {{ channel: any, onOpen: (dialog: ChannelDialog) => void, onChanged: () => void, onEdit?: () => void, onRemoved: () => void }}
 * props - The channel, a dialog opener, what to do after a change, what opens
 * its form, and what to do once removed
 * @returns {(action: ChannelAction | 'disable' | 'remove') => Promise<void>}
 * Runs one action
 */
const runner =
  ({ channel, onOpen, onChanged, onEdit, onRemoved }) =>
  async action => {
    if (action === 'edit') {
      onEdit?.();

      return;
    }

    if (action !== 'remove' && action !== 'disable' && opensDialog(action)) {
      onOpen(action);

      return;
    }

    const done = await runChannelAction(channel, action);
    if (!done) {
      return;
    }

    if (action === 'remove') {
      onRemoved();
    } else {
      onChanged();
    }
  };

/**
 * The buttons of a channel card: what its state asks for next, or a test
 * message once it works (see `channelActions`), and a menu with the rest.
 * Edit is left out where the channel's form is on the same page.
 *
 * @param
 * {{ channel: any, actions: ChannelActions, onOpen: (dialog: ChannelDialog) => void, onChanged: () => void, onEdit?: () => void, onRemoved: () => void }}
 * props - The channel, its actions, a dialog opener, what to do after a
 * change, what opens its form, and what to do once removed
 * @returns {Markup} The button row
 */
const ChannelControls = ({
  channel,
  actions,
  onOpen,
  onChanged,
  onEdit,
  onRemoved,
}) => {
  const editsNext = actions.next?.action === 'edit';
  const [main, menu] = split(
    editsNext && !onEdit ? { ...actions, next: null } : actions
  );
  const run = runner({ channel, onOpen, onChanged, onEdit, onRemoved });

  return html`<div class="row control-row end" data-size="small">
    ${
      main &&
      html`<${ActionButton} class="small" onClick=${() => run(main.action)}
        ><${Icon} name=${ACTION_ICONS[main.action]} />${main.label}<//
      >`
    }
    <${ActionMenu} label=${`More actions for ${channel.label || channel.id}`}>
      ${menu.map(
        button =>
          html`<${ActionButton}
            class="small ghost"
            onClick=${() => run(button.action)}
            ><${Icon} name=${ACTION_ICONS[button.action]} />${button.label}<//
          >`
      )}
      ${
        !editsNext &&
        onEdit &&
        html`<button type="button" class="small ghost" onClick=${onEdit}>
          <${Icon} name="edit" />Edit
        </button>`
      }
      ${
        channel.enabled &&
        html`<${ActionButton}
          class="small ghost"
          onClick=${() => run('disable')}
          ><${Icon} name="pause" />Disable<//
        >`
      }
      <${ActionButton} class="small ghost danger" onClick=${() => run('remove')}
        ><${Icon} name="trash" />Remove<//
      >
    <//>
  </div>`;
};

/**
 * Sends a test message to the channel's group.
 *
 * @param {{ channel: any, open: boolean, onClose: () => void }} props - The
 * channel, whether the dialog is open, and its close handler
 * @returns {Markup} The dialog
 */
const TestMessageDialog = ({ channel, open, onClose }) => {
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState('Hello from Vespiary');
  /** Sends the message and reports the outcome as a toast. */
  const send = async () => {
    setBusy(true);
    try {
      const result = await api.post(
        `/messaging/channels/${encodeURIComponent(channel.id)}/test`,
        { text: text.trim() || undefined }
      );
      const failed = result?.ok === false;
      toast(
        result?.detail ?? (failed ? 'The test failed.' : 'Test message sent.'),
        failed ? 'danger' : 'ok'
      );
      if (!failed) {
        onClose();
      }
    } catch (caught) {
      toastError(caught);
    } finally {
      setBusy(false);
    }
  };

  return html`<${Modal}
    open=${open}
    title="Send a test message"
    onClose=${onClose}
    busy=${busy}
    onSubmit=${send}
  >
    <${MarkdownField}
      plain
      label="Message"
      value=${text}
      onInput=${setText}
      rows=${3}
    />
    <p class="muted small">Sent to the channel's group.</p>
    <${DialogActions} onCancel=${onClose} label="Send" />
  <//>`;
};

/**
 * One configured channel (as listed by GET /messaging/channels, status
 * included), with the actions its state and platform allow: the next step
 * (pair, pick a group, connect, enable, or a new token) as its button with a
 * hint, everything else in its menu.
 *
 * @param
 * {{ channel: any, onChanged: () => void, onEdit?: () => void, onRemoved?: () => void, children?: Markup }}
 * props - The channel, what to do after a change, what opens its form (none
 * where the form is beside the card), what to do once it is removed, and what
 * its own page shows above the buttons
 * @returns {Markup} The card
 */
export const ChannelCard = ({
  channel,
  onChanged,
  onEdit,
  onRemoved = onChanged,
  children,
}) => {
  const [dialog, setDialog] = useState(/** @type {ChannelDialog} */ (null));
  const edits = useChannelDraft(channel);
  const state = channel.status ?? (channel.enabled ? 'unknown' : 'disabled');
  const actions = channelActions(channel);
  // The hint says what the next step does, which the status detail (such
  // as "no phone linked yet") only repeats. An error's detail stays, and
  // so does an open pairing window's, which says how far it got.
  const note = actions.hint ?? channel.detail;
  /** Closes the open dialog. */
  const close = () => setDialog(null);
  /** Drops the unsaved edits too: another channel may get this one's id. */
  const removed = () => {
    edits.discard();
    onRemoved();
  };
  /** Closes the dialog and reloads the channels. */
  const done = () => {
    setDialog(null);
    onChanged();
  };

  return html`<${ItemCard}
    class="name-line"
    title=${channel.label || channel.id}
    subtitle=${platformLabel(channel.platform)}
    aside=${html`<${StateBadge} state=${state} />`}
  >
    ${note ? html`<p class="muted small">${note}</p>` : null}
    <${ChannelDetails} channel=${channel} />
    ${children}
    <${ChannelControls}
      channel=${channel}
      actions=${actions}
      onOpen=${setDialog}
      onChanged=${onChanged}
      onEdit=${onEdit}
      onRemoved=${removed}
    />
    <${Modal} open=${dialog === 'pair'} title="Pair WhatsApp" onClose=${close}>
      <${PairingPanel} channelId=${channel.id} onPaired=${onChanged} />
    <//>
    <${Modal}
      open=${dialog === 'groups'}
      title="Pick the group"
      onClose=${close}
    >
      <${GroupPicker} channel=${channel} onDone=${done} />
    <//>
    <${TestMessageDialog}
      channel=${channel}
      open=${dialog === 'test'}
      onClose=${close}
    />
  <//>`;
};
