import { useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { channelActions } from '../../lib/channel-actions.mjs';
import { platformLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { ActionButton } from '../buttons.mjs';
import { confirmAction, DialogActions, Modal } from '../dialog.mjs';
import { Icon } from '../icons.mjs';
import { ItemCard } from '../item-card.mjs';
import { Entry, KeyValues } from '../key-values.mjs';
import { MarkdownField } from '../markdown-field.mjs';
import { Badge, StateBadge, Time } from '../ui.mjs';
import { ChannelForm } from './channel-form.mjs';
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

/** @typedef {null | 'edit' | 'pair' | 'groups' | 'test'} ChannelDialog */

/**
 * Whether an action opens one of the card's dialogs instead of calling the
 * API.
 *
 * @param {ChannelAction} action - The action
 * @returns {action is 'pair' | 'groups' | 'test' | 'edit'} True for pair,
 * pick a group, test message and edit
 */
const opensDialog = action =>
  action === 'pair' ||
  action === 'groups' ||
  action === 'test' ||
  action === 'edit';

/**
 * Connects, disconnects or unlinks a channel (unlinking asks first).
 *
 * @param {string} channelId - The channel
 * @param {'connect' | 'disconnect' | 'unlink'} action - What to do
 * @returns {Promise<boolean>} False when the user backed out
 */
const runChannelAction = async (channelId, action) => {
  const path = encodeURIComponent(channelId);
  if (action === 'connect') {
    await api.post(`/messaging/channels/${path}/connect`, {});

    return true;
  }

  if (action === 'disconnect') {
    await api.post(`/messaging/channels/${path}/disconnect`, {});

    return true;
  }

  const ok = await confirmAction({
    title: 'Unlink this WhatsApp number?',
    body: 'Vespiary logs out of WhatsApp and forgets the session. You need to pair again to use it.',
    confirmLabel: 'Unlink',
    danger: true,
  });
  if (ok) {
    await api.post(`/messaging/channels/${path}/logout`, {});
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

/**
 * Account, group, duties and state of a channel.
 *
 * @param {{ channel: any }} props - The channel
 * @returns {Markup} The key-value list
 */
const ChannelDetails = ({ channel }) =>
  html`<${KeyValues} small=${true}>
    ${channel.account ? html`<${Entry} term="Account">${channel.account}<//>` : null}
    <${Entry} term="Group">
      ${channel.group ? html`<code>${channel.group}</code>` : html`<span class="muted">not picked yet</span>`}
    <//>
    <${Entry} term="Does">${duties(channel)}<//>
    ${channel.since ? html`<${Entry} term="Since"><${Time} at=${channel.since} /><//>` : null}
    ${channel.enabled ? null : html`<${Entry} term="State"><${Badge} tone="warn">Disabled<//><//>`}
  <//>`;

/** The icons of the channel actions that have one. */
const ACTION_ICONS = /** @type {Record<string, string>} */ ({
  pair: 'qr',
  connect: 'link',
  edit: 'edit',
  enable: 'play',
});

/**
 * The icon before a channel action's label, if it has one.
 *
 * @param {{ action: string }} props - The action
 * @returns {Markup} The icon, or nothing
 */
const ActionIcon = ({ action }) =>
  ACTION_ICONS[action] ? html`<${Icon} name=${ACTION_ICONS[action]} />` : null;

/**
 * The card's buttons for the actions that apply to the channel now, the next
 * step as the primary one.
 *
 * @param
 * {{ next: ChannelButton | null, more: ChannelButton[], run: (action: ChannelAction) => Promise<void> }}
 * props - The next step, the other actions and what runs one
 * @returns {Markup} The buttons, or nothing when none applies
 */
const StateActions = ({ next, more, run }) => {
  if (!next && more.length === 0) {
    return null;
  }

  return html`<div class="row control-row" data-size="small">
    ${
      next
        ? html`<${ActionButton}
            class="small primary"
            onClick=${() => run(next.action)}
            ><${ActionIcon} action=${next.action} />${next.label}<//
          >`
        : null
    }
    ${more.map(
      button =>
        html`<${ActionButton} class="small" onClick=${() => run(button.action)}
          ><${ActionIcon} action=${button.action} />${button.label}<//
        >`
    )}
  </div>`;
};

/**
 * The buttons of a channel card: what its state allows (see
 * `channelActions`), then disable, edit (unless editing is the next step
 * already) and remove.
 *
 * @param
 * {{ channel: any, actions: ChannelActions, onOpen: (dialog: ChannelDialog) => void, onChanged: () => void }}
 * props - The channel, its actions, a dialog opener and what to do after a
 * change
 * @returns {Markup} The button row
 */
const ChannelControls = ({ channel, actions, onOpen, onChanged }) => {
  const path = encodeURIComponent(channel.id);
  /** Enables or disables the channel. */
  const toggle = async () => {
    await api.patch(`/messaging/channels/${path}`, {
      enabled: !channel.enabled,
    });
    onChanged();
  };
  /** @param {ChannelAction} action - What to do */
  const run = async action => {
    if (action === 'enable') {
      await toggle();

      return;
    }

    if (opensDialog(action)) {
      onOpen(action);

      return;
    }

    const done = await runChannelAction(channel.id, action);
    if (done) {
      onChanged();
    }
  };
  /** Removes the channel after a confirmation. */
  const remove = async () => {
    const ok = await confirmAction({
      title: `Remove ${channel.label || channel.id}?`,
      body: 'Vespiary disconnects from this channel and forgets its tokens and session.',
      confirmLabel: 'Remove channel',
      danger: true,
    });
    if (!ok) {
      return;
    }

    await api.del(`/messaging/channels/${path}`);
    toast('Channel removed.', 'ok');
    onChanged();
  };

  // The state's actions and the channel's own (disable, edit, remove) are two
  // groups, so the second wraps as a whole when both do not fit on one line;
  // `end` keeps it at the right of its own line, as the spacer does on one.
  return html`<div class="row end">
    <${StateActions} next=${actions.next} more=${actions.more} run=${run} />
    <span class="spacer"></span>
    <div class="row control-row" data-size="small">
      ${channel.enabled ? html`<${ActionButton} class="small" onClick=${toggle}>Disable<//>` : null}
      ${actions.next?.action === 'edit' ? null : html`<button type="button" class="small" onClick=${() => onOpen('edit')}><${Icon} name="edit" />Edit</button>`}
      <${ActionButton}
        class="small danger"
        onClick=${remove}
        label=${`Remove ${channel.id}`}
        ><${Icon} name="trash"
      /><//>
    </div>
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
    <p class="muted small">
      Sent to the channel's group, <code>${channel.group}</code>.
    </p>
    <${DialogActions} onCancel=${onClose} label="Send" />
  <//>`;
};

/**
 * One configured channel (as listed by GET /messaging/channels, status
 * included), with the actions its state and platform allow: the next step
 * (pair, pick a group, connect, enable, or a new token) as the primary
 * button with a hint, the others beside it, then edit and remove.
 *
 * @param {{ channel: any, allIds: string[], onChanged: () => void }} props
 * - The channel, every channel id in use, and what to do after a change
 * @returns {Markup} The card
 */
export const ChannelCard = ({ channel, allIds, onChanged }) => {
  const [dialog, setDialog] = useState(/** @type {ChannelDialog} */ (null));
  const state = channel.status ?? (channel.enabled ? 'unknown' : 'disabled');
  const actions = channelActions(channel);
  // The hint says what the next step does, which the status detail (such
  // as "no phone linked yet") only repeats. An error's detail stays, and
  // so does an open pairing window's, which says how far it got.
  const note = actions.hint ?? channel.detail;
  /** Closes the open dialog. */
  const close = () => setDialog(null);
  /** Closes the dialog and reloads the channels. */
  const done = () => {
    setDialog(null);
    onChanged();
  };

  return html`<${ItemCard}
    title=${channel.label || channel.id}
    subtitle=${html`${platformLabel(channel.platform)} · <code>${channel.id}</code>`}
    aside=${html`<${StateBadge} state=${state} />`}
  >
    ${note ? html`<p class="muted small">${note}</p>` : null}
    <${ChannelDetails} channel=${channel} />
    <${ChannelControls}
      channel=${channel}
      actions=${actions}
      onOpen=${setDialog}
      onChanged=${onChanged}
    />
    <${Modal}
      open=${dialog === 'edit'}
      title=${`Edit ${channel.label || channel.id}`}
      onClose=${close}
      wide=${true}
    >
      <${ChannelForm}
        channel=${channel}
        existingIds=${allIds}
        onDone=${done}
        onCancel=${close}
      />
    <//>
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
