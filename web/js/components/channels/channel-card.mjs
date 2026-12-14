import { useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { platformLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { ActionButton } from '../buttons.mjs';
import { confirmAction, DialogActions, Modal } from '../dialog.mjs';
import { TextField } from '../fields.mjs';
import { Icon } from '../icons.mjs';
import { Badge, Entry, StateBadge, Time } from '../ui.mjs';
import { ChannelForm } from './channel-form.mjs';
import { GroupPicker } from './group-picker.mjs';
import { PairingPanel } from './pairing-panel.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @typedef {null | 'edit' | 'pair' | 'groups' | 'test'} ChannelDialog */

/**
 * Connects, disconnects or unlinks a channel (unlinking asks first).
 *
 * @param {string} channelId - The channel
 * @param {'connect' | 'disconnect' | 'logout'} action - What to do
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
  html`<dl class="kv small">
    ${channel.account ? html`<${Entry} term="Account">${channel.account}<//>` : null}
    <${Entry} term="Group">
      ${channel.group ? html`<code>${channel.group}</code>` : html`<span class="muted">not picked yet</span>`}
    <//>
    <${Entry} term="Does">${duties(channel)}<//>
    ${channel.since ? html`<${Entry} term="Since"><${Time} at=${channel.since} /><//>` : null}
    ${channel.enabled ? null : html`<${Entry} term="State"><${Badge} tone="warn">disabled<//><//>`}
  </dl>`;

/**
 * Connect or disconnect, depending on the connection state of an enabled
 * channel.
 *
 * @param
 * {{ channel: any, state: string, run: (action: 'connect' | 'disconnect' | 'logout') => Promise<void> }}
 * props - The channel, its state and the action runner
 * @returns {Markup} The button, or nothing for a disabled channel
 */
const ConnectionButton = ({ channel, state, run }) => {
  if (!channel.enabled) {
    return null;
  }

  return state === 'connected' || state === 'connecting'
    ? html`<${ActionButton} class="small" onClick=${() => run('disconnect')}
        >Disconnect<//
      >`
    : html`<${ActionButton} class="small" onClick=${() => run('connect')}
        >Connect<//
      >`;
};

/**
 * The buttons of a channel card.
 *
 * @param
 * {{ channel: any, state: string, onOpen: (dialog: ChannelDialog) => void, onChanged: () => void }}
 * props - The channel, its state, a dialog opener and what to do after a change
 * @returns {Markup} The button row
 */
const ChannelControls = ({ channel, state, onOpen, onChanged }) => {
  const path = encodeURIComponent(channel.id);
  const whatsapp = channel.platform === 'whatsapp';
  /** @param {'connect' | 'disconnect' | 'logout'} action - What to do */
  const run = async action => {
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
  /** Enables or disables the channel. */
  const toggle = async () => {
    await api.patch(`/messaging/channels/${path}`, {
      enabled: !channel.enabled,
    });
    onChanged();
  };

  return html`<div class="row">
    ${whatsapp ? html`<button type="button" class="small" onClick=${() => onOpen('pair')}>Pair</button>` : null}
    <button type="button" class="small" onClick=${() => onOpen('groups')}>
      Pick group
    </button>
    <button type="button" class="small" onClick=${() => onOpen('test')}>
      Test message
    </button>
    <${ConnectionButton} channel=${channel} state=${state} run=${run} />
    ${whatsapp && state === 'connected' ? html`<${ActionButton} class="small" onClick=${() => run('logout')}>Unlink<//>` : null}
    <span class="spacer"></span>
    <${ActionButton} class="small" onClick=${toggle}
      >${channel.enabled ? 'Disable' : 'Enable'}<//
    >
    <button type="button" class="small" onClick=${() => onOpen('edit')}>
      Edit
    </button>
    <${ActionButton}
      class="small danger"
      onClick=${remove}
      label=${`Remove ${channel.id}`}
      ><${Icon} name="trash"
    /><//>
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
  const [text, setText] = useState('Hello from Vespiary');
  /** Sends the message and reports the outcome as a toast. */
  const send = async () => {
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
      onClose();
    } catch (caught) {
      toastError(caught);
    }
  };

  return html`<${Modal}
    open=${open}
    title="Send a test message"
    onClose=${onClose}
    onSubmit=${send}
  >
    <${TextField}
      label="Message"
      value=${text}
      onInput=${setText}
      multiline=${true}
      rows=${3}
    />
    <p class="muted small">
      Sent to the channel's group${channel.group ? '' : ' (pick one first)'}.
    </p>
    <${DialogActions} onCancel=${onClose} label="Send" />
  <//>`;
};

/**
 * One configured channel (as listed by GET /messaging/channels, status
 * included): connect/disconnect, pairing, test message, group, edit and remove.
 *
 * @param {{ channel: any, allIds: string[], onChanged: () => void }} props
 * - The channel, every channel id in use, and what to do after a change
 * @returns {Markup} The card
 */
export const ChannelCard = ({ channel, allIds, onChanged }) => {
  const [dialog, setDialog] = useState(/** @type {ChannelDialog} */ (null));
  const state = channel.status ?? (channel.enabled ? 'unknown' : 'disabled');
  /** Closes the open dialog. */
  const close = () => setDialog(null);
  /** Closes the dialog and reloads the channels. */
  const done = () => {
    setDialog(null);
    onChanged();
  };

  return html`<article
    class="card stack"
    aria-labelledby=${`channel-${channel.id}`}
  >
    <div class="row between">
      <div>
        <h3 id=${`channel-${channel.id}`}>${channel.label || channel.id}</h3>
        <span class="muted small"
          >${platformLabel(channel.platform)} · <code>${channel.id}</code></span
        >
      </div>
      <${StateBadge} state=${state} />
    </div>
    ${channel.detail ? html`<p class="muted small">${channel.detail}</p>` : null}
    <${ChannelDetails} channel=${channel} />
    <${ChannelControls}
      channel=${channel}
      state=${state}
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
  </article>`;
};
