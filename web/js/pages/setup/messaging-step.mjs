import { useState } from 'preact/hooks';

import { ChannelForm } from '../../components/channels/channel-form.mjs';
import { GroupPicker } from '../../components/channels/group-picker.mjs';
import { PairingPanel } from '../../components/channels/pairing-panel.mjs';
import { FormActions } from '../../components/fields.mjs';
import { Notice } from '../../components/notice.mjs';
import { Card, Loading } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { platformLabel } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { StepFooter } from './steps.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @typedef {'form' | 'pair' | 'group' | 'ready'} Phase */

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
 * @param {{ channel: any, onNext: () => void }} props - The channel, and what
 * to do once paired or skipped
 * @returns {Markup} The card
 */
const PairCard = ({ channel, onNext }) =>
  html`<${Card} title="Pair WhatsApp">
    <${PairingPanel}
      channelId=${channel.id}
      onPaired=${() => setTimeout(onNext, AFTER_PAIRING_MS)}
    />
    <${FormActions}>
      <button type="button" onClick=${onNext}>I'll pair later</button>
    <//>
  <//>`;

/**
 * Picks the group of a new channel, which can be put off.
 *
 * @param {{ channel: any, onNext: () => void }} props - The channel, and what
 * to do once picked or skipped
 * @returns {Markup} The card
 */
const GroupCard = ({ channel, onNext }) =>
  html`<${Card} title="Pick the group">
    <${GroupPicker} channel=${channel} onDone=${onNext} />
    <${FormActions}>
      <button type="button" class="ghost" onClick=${onNext}>
        Pick it later
      </button>
    <//>
  <//>`;

/**
 * Says the channel is set up.
 *
 * @param {{ channel: any, onAnother: () => void }} props - The channel, and how
 * to add another
 * @returns {Markup} The notice
 */
const ReadyNotice = ({ channel, onAnother }) =>
  html`<${Notice}
    tone="ok"
    role="status"
    title=${`${channel?.label || channel?.id} is set up`}
  >
    <p>
      Test it under
      <a href=${href('/integrations/chat')}>Integrations → Chat</a> at any time.
    </p>
    <button type="button" class="small" onClick=${onAnother}>
      Add another channel
    </button>
  <//>`;

/**
 * The card of the current phase: add, pair, pick a group, or done.
 *
 * @param
 * {{ phase: Phase, channel: any, existing: any[], setPhase: (phase: Phase) => void, onSaved: (channel: any) => void }}
 * props - The phase, the new channel, the existing ones, a phase setter, and
 * what to do after a save
 * @returns {Markup} The card
 */
const PhaseView = ({ phase, channel, existing, setPhase, onSaved }) => {
  switch (phase) {
    case 'form':
      return html`<${Card} title="Add a channel">
        <${ChannelForm}
          existingIds=${existing.map(item => item.id)}
          onDone=${onSaved}
        />
      <//>`;
    case 'pair':
      return channel
        ? html`<${PairCard}
            channel=${channel}
            onNext=${() => setPhase('group')}
          />`
        : null;
    case 'group':
      return channel
        ? html`<${GroupCard}
            channel=${channel}
            onNext=${() => setPhase('ready')}
          />`
        : null;
    default:
      return html`<${ReadyNotice}
        channel=${channel}
        onAnother=${() => setPhase('form')}
      />`;
  }
};

/**
 * Adds a chat channel, pairs it if it is WhatsApp, and picks its group.
 *
 * @returns {Markup} The step
 */
export const MessagingStep = () => {
  const messaging = useResource(
    signal => api.get('/messaging/channels', { signal }),
    []
  );
  const [channel, setChannel] = useState(/** @type {any} */ (null));
  const [phase, setPhase] = useState(/** @type {Phase} */ ('form'));
  /** @type {any[]} */
  const existing = messaging.data?.channels ?? [];

  /** @param {any} saved - The channel just added */
  const onSaved = saved => {
    setChannel(saved);
    setPhase(saved.platform === 'whatsapp' ? 'pair' : 'group');
    void messaging.reload();
  };

  if (messaging.loading) {
    return html`<${Loading} />`;
  }

  return html`<div class="stack">
    <p>
      Chat is how Vespiary reaches you: progress, questions and approvals in a
      group, and you can message it back.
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
