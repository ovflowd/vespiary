import { useEffect, useState } from 'preact/hooks';

import { ChannelCard } from '../components/channels/channel-card.mjs';
import { ChannelForm } from '../components/channels/channel-form.mjs';
import { Modal } from '../components/dialog.mjs';
import { Icon } from '../components/icons.mjs';
import { PeoplePanel, useChatPlatforms } from '../components/people.mjs';
import {
  Card,
  Empty,
  ErrorNotice,
  Loaded,
  PageHeader,
} from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { href, location, navigate } from '../lib/router.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * The chat channels, each as a card, and a dialog to add one: the Chat
 * section of the Integrations page.
 *
 * @returns {Markup} The panel
 */
export const ChannelsPanel = () => {
  const messaging = useResource(
    signal => api.get('/messaging/channels', { signal }),
    [],
    { events: ['messaging.status', 'settings.changed'] }
  );
  const [adding, setAdding] = useState(false);
  /** @type {any[]} */
  const channels = messaging.data?.channels ?? [];
  const ids = channels.map(channel => channel.id);
  /** Closes the dialog and reloads the channels. */
  const added = () => {
    setAdding(false);
    void messaging.reload();
  };

  return html`<div class="stack">
    <div class="row between">
      <p class="muted">
        WhatsApp, Telegram, Discord and Slack. Chat-wide options (progress
        level, approvals, attachments, voice notes) are under
        <a href=${href('/settings/messaging')}>Settings → messaging</a>.
      </p>
      <button type="button" class="primary" onClick=${() => setAdding(true)}>
        <${Icon} name="plus" />Add channel
      </button>
    </div>
    <${ErrorNotice} error=${messaging.error} retry=${messaging.reload} />
    <${Loaded}
      loading=${messaging.loading}
      empty=${channels.length === 0}
      fallback=${html`<${Card}><${Empty} title="No channels yet">Add one to reach Vespiary from your phone.<//><//>`}
    >
      <div class="grid wide">
        ${channels.map(channel => html`<${ChannelCard} channel=${channel} allIds=${ids} onChanged=${messaging.reload} />`)}
      </div>
    <//>
    <${Modal}
      open=${adding}
      title="Add a channel"
      onClose=${() => setAdding(false)}
      wide=${true}
    >
      <${ChannelForm}
        existingIds=${ids}
        onDone=${added}
        onCancel=${() => setAdding(false)}
      />
    <//>
  </div>`;
};

/**
 * The humans Vespiary talks to, and the passkeys that sign them in to the
 * dashboard. Chat channels moved to the Integrations page; links to the old
 * Channels tab go there.
 *
 * @returns {Markup} The page
 */
export const MessagingPage = () => {
  const channels = location.value.query.get('tab') === 'channels';
  const platforms = useChatPlatforms();

  useEffect(() => {
    if (channels) {
      navigate('/integrations/chat', { replace: true });
    }
  }, [channels]);

  return html`<${PageHeader}
      title="People"
      description="The humans Vespiary talks to: their roles, the chat identities that reach them, and the passkeys and invites that sign them in to this dashboard."
    >
      <a class="button" href=${href('/integrations/chat')}>Chat channels</a>
    <//>
    <${PeoplePanel} platforms=${platforms} />`;
};
