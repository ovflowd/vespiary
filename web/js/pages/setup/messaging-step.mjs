import { useState } from 'preact/hooks';

import { ChannelForm } from '../../components/channels/channel-form.mjs';
import { GroupPicker } from '../../components/channels/group-picker.mjs';
import { PairingPanel } from '../../components/channels/pairing-panel.mjs';
import { FormActions } from '../../components/fields/form-actions.mjs';
import { Icon } from '../../components/icons.mjs';
import { Notice } from '../../components/notice.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { api } from '../../lib/api.mjs';
import { platformLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { StepFooter, StepSection } from './steps.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Where adding a channel is: its form, pairing, its group, then set up
 * (`ready`) or added with something left to do (`added`).
 *
 * @typedef {'form' | 'pair' | 'group' | 'ready' | 'added'} Phase
 */

/** Pause after pairing before moving on, so the success message can be read. */
const AFTER_PAIRING_MS = 1500;

/**
 * The channels configured already.
 *
 * @param {{ channels: any[] }} props - The channels
 * @returns {Markup} A notice, or nothing when there is none
 */
const ExistingChannels = ({ channels }) => {
  if (channels.length === 0) {
    return null;
  }

  return html`<${Notice} tone="ok" title="Already configured">
    <p>
      ${channels.map(item => `${item.label || item.id} (${platformLabel(item.platform)})`).join(', ')}.
      Add another or continue.
    </p>
  <//>`;
};

/**
 * Pairing of a new WhatsApp channel, which can be put off.
 *
 * @param
 * {{ channel: any, onPaired: () => void, onLater: () => void }}
 * props - The channel, and what to do once paired or put off
 * @returns {Markup} The section
 */
const PairCard = ({ channel, onPaired, onLater }) =>
  html`<${StepSection} title="Pair WhatsApp">
    <${PairingPanel}
      channelId=${channel.id}
      onPaired=${() => setTimeout(onPaired, AFTER_PAIRING_MS)}
    />
    <${FormActions}>
      <button type="button" onClick=${onLater}>I'll pair later</button>
    <//>
  <//>`;

/** Statuses that waiting does not fix: someone has to act on the card. */
const STUCK = new Set(['error', 'needs_pairing']);

/**
 * Why the groups cannot be listed yet: the channel is still starting or
 * connecting, or it cannot until someone acts on its card.
 *
 * @param {{ live: any }} props - The channel as listed, with its status
 * @returns {Markup} A waiting line, or what is wrong
 */
const NotConnected = ({ live }) => {
  const chat = html`<a href=${href('/integrations/chat')}
    >Integrations → Chat</a
  >`;

  if (live?.status === 'disabled') {
    return html`<${Notice} tone="warn" title="The channel is disabled">
      <p>Enable it under ${chat}, then pick the group there.</p>
    <//>`;
  }

  // An admin's disconnect says so in the detail; a new channel that is only
  // stopped is waiting for the hub to start it.
  if (STUCK.has(live?.status) || (live?.status === 'stopped' && live.detail)) {
    return html`<${Notice} tone="warn" title="The channel is not connected">
      <p>${live.detail ?? live.status.replaceAll('_', ' ')}</p>
      <p>Fix it under ${chat}, then pick the group there.</p>
    <//>`;
  }

  if (live?.status === 'stopped') {
    return html`<${SkeletonCard}
        shape="form"
        label="Waiting for the channel to start…"
      />
      <p class="muted small">
        The node that runs the chat connections starts it. If it stays stopped,
        connect it under ${chat}.
      </p>`;
  }

  return html`<${SkeletonCard}
    shape="form"
    label="Waiting for the channel to connect…"
  />`;
};

/**
 * Picks the group of a new channel once it is connected, which can be put off.
 *
 * @param
 * {{ channel: any, live: any, onPicked: () => void, onLater: () => void }}
 * props - The channel as saved, as listed now with its status, and what to do
 * once picked or put off
 * @returns {Markup} The card
 */
const GroupCard = ({ channel, live, onPicked, onLater }) =>
  html`<${StepSection} title="Pick the group">
    ${live?.status === 'connected' ? html`<${GroupPicker} channel=${channel} onDone=${onPicked} />` : html`<${NotConnected} live=${live} />`}
    <${FormActions}>
      <button type="button" class="ghost" onClick=${onLater}>
        Pick it later
      </button>
    <//>
  <//>`;

/**
 * What is left to do on a channel that is only added, under `chat`.
 *
 * @param {any} channel - The channel as saved
 * @param {Markup} chat - A link to its card
 * @returns {Markup} The sentence
 */
const leftToDo = (channel, chat) =>
  channel?.enabled === false
    ? html`It is disabled. Enable it under ${chat} when you want it to connect.`
    : html`Its card under ${chat} shows what is left to do, like pairing it or
      picking its group.`;

/**
 * Says the channel is set up once its group is picked, or what is left when
 * it was saved disabled or pairing or the group was put off. The phase says
 * which, so the notice does not change while the channel reconnects with its
 * new group.
 *
 * @param {{ channel: any, ready: boolean, onAnother: () => void }} props - The
 * channel as saved, whether its group was picked, and how to add another
 * @returns {Markup} The notice
 */
const ReadyNotice = ({ channel, ready, onAnother }) => {
  const name = channel?.label || channel?.id;
  const chat = html`<a href=${href('/integrations/chat')}
    >Integrations → Chat</a
  >`;

  return html`<${Notice}
    tone="ok"
    role="status"
    title=${ready ? `${name} is set up` : `${name} is added`}
  >
    <p>
      ${ready ? html`You can test it under ${chat}.` : leftToDo(channel, chat)}
    </p>
    <button type="button" class="small" onClick=${onAnother}>
      <${Icon} name="plus" />Add another channel
    </button>
  <//>`;
};

/**
 * The card of the current phase: add, pair, pick a group, or done. Pairing
 * put off skips the group, which only a paired channel can list.
 *
 * @param
 * {{ phase: Phase, channel: any, existing: any[], setPhase: (phase: Phase) => void, onSaved: (channel: any) => void }}
 * props - The phase, the new channel, the channels as listed now, a phase
 * setter, and what to do after a save
 * @returns {Markup} The card
 */
const PhaseView = ({ phase, channel, existing, setPhase, onSaved }) => {
  switch (phase) {
    case 'form':
      return html`<${StepSection} title="Add a channel">
        <${ChannelForm}
          existingIds=${existing.map(item => item.id)}
          onDone=${onSaved}
        />
      <//>`;
    case 'pair':
      return channel
        ? html`<${PairCard}
            channel=${channel}
            onPaired=${() => setPhase('group')}
            onLater=${() => setPhase('added')}
          />`
        : null;
    case 'group':
      return channel
        ? html`<${GroupCard}
            channel=${channel}
            live=${existing.find(item => item.id === channel.id)}
            onPicked=${() => setPhase('ready')}
            onLater=${() => setPhase('added')}
          />`
        : null;
    default:
      return html`<${ReadyNotice}
        channel=${channel}
        ready=${phase === 'ready'}
        onAnother=${() => setPhase('form')}
      />`;
  }
};

/**
 * The phase after a channel is saved: a disabled one cannot pair or list
 * groups, so it is only added; WhatsApp pairs first, the others pick their
 * group.
 *
 * @param {any} saved - The channel just added
 * @returns {Phase} The next phase
 */
const afterSave = saved => {
  if (!saved.enabled) {
    return 'added';
  }

  return saved.platform === 'whatsapp' ? 'pair' : 'group';
};

/**
 * Adds a chat channel, pairs it if it is WhatsApp, and picks its group.
 *
 * @param {{ onChange?: () => void }} props - Rechecks the steps after an add
 * @returns {Markup} The step
 */
export const MessagingStep = ({ onChange }) => {
  const messaging = useResource(
    signal => api.get('/messaging/channels', { signal }),
    [],
    { events: ['messaging.status', 'settings.changed'] }
  );
  const [channel, setChannel] = useState(/** @type {any} */ (null));
  const [phase, setPhase] = useState(/** @type {Phase} */ ('form'));
  /** @type {any[]} */
  const existing = messaging.data?.channels ?? [];

  /** @param {any} saved - The channel just added */
  const onSaved = saved => {
    setChannel(saved);
    setPhase(afterSave(saved));
    void messaging.reload();
    onChange?.();
  };

  if (messaging.loading) {
    return html`<${SkeletonCard} shape="form" />`;
  }

  return html`<div class="stack">
    <p>
      Vespiary sends progress, questions and approvals by private message. In a
      chat group it answers commands and mentions.
    </p>
    ${phase === 'form' ? html`<${ExistingChannels} channels=${existing} />` : null}
    <${PhaseView}
      phase=${phase}
      channel=${channel}
      existing=${existing}
      setPhase=${setPhase}
      onSaved=${onSaved}
    />
    <${StepFooter} step="messaging" skippable=${existing.length === 0} />
  </div>`;
};
