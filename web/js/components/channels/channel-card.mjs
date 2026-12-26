import { useState } from 'preact/hooks';

import { channelActions } from '../../lib/channel-actions.mjs';
import { platformLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { ActionMenu } from '../action-menu.mjs';
import { ActionButton } from '../buttons/action-button.mjs';
import { Modal } from '../dialog.mjs';
import { Icon } from '../icons.mjs';
import { ItemCard } from '../item-card.mjs';
import { Entry, KeyValues } from '../key-values.mjs';
import { Tooltip } from '../tooltip.mjs';
import { StateBadge } from '../ui/state-badge.mjs';
import { Time } from '../ui/time.mjs';
import { ChannelForm } from './channel-form.mjs';
import { groupName, runChannelAction } from './channel-requests.mjs';
import { GroupPicker } from './group-picker.mjs';
import { PairingPanel } from './pairing-panel.mjs';
import { TestMessageDialog } from './test-message-dialog.mjs';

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
 * The buttons of a channel card: what its state asks for next, or a test
 * message once it works (see `channelActions`), and a menu with the rest.
 *
 * @param
 * {{ channel: any, actions: ChannelActions, onOpen: (dialog: ChannelDialog) => void, onChanged: () => void }}
 * props - The channel, its actions, a dialog opener and what to do after a
 * change
 * @returns {Markup} The button row
 */
const ChannelControls = ({ channel, actions, onOpen, onChanged }) => {
  const [main, menu] = split(actions);
  /** @param {ChannelAction | 'disable' | 'remove'} action - What to do */
  const run = async action => {
    if (action !== 'remove' && action !== 'disable' && opensDialog(action)) {
      onOpen(action);

      return;
    }

    const done = await runChannelAction(channel, action);
    if (done) {
      onChanged();
    }
  };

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
        actions.next?.action !== 'edit' &&
        html`<button
          type="button"
          class="small ghost"
          onClick=${() => onOpen('edit')}
        >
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
 * One configured channel (as listed by GET /messaging/channels, status
 * included), with the actions its state and platform allow: the next step
 * (pair, pick a group, connect, enable, or a new token) as its button with a
 * hint, everything else in its menu.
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
  /**
   * Closes the open dialog.
   * @returns {void} No return value.
   */
  const close = () => setDialog(null);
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
