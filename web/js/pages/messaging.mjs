import { useEffect, useState } from 'preact/hooks';

import { ChannelCard } from '../components/channels/channel-card.mjs';
import { ChannelForm } from '../components/channels/channel-form.mjs';
import { WebChatCard } from '../components/chat/web-card.mjs';
import { Modal } from '../components/dialog.mjs';
import { Icon } from '../components/icons.mjs';
import { PeoplePanel, useChatPlatforms } from '../components/people.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { Card } from '../components/ui/card.mjs';
import { Empty } from '../components/ui/empty.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { Loaded } from '../components/ui/loaded.mjs';
import { SectionHeader } from '../components/ui/section-header.mjs';
import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { href, location, navigate } from '../lib/router.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { integrationPath } from './integrations/sections.mjs';
import { LinkedAccounts } from './profile/git-links.mjs';

/** @import { Markup, Resource } from '../types.d.ts' */

/**
 * The chat channels with their status, kept fresh.
 *
 * @returns {Resource<any>} GET /messaging/channels
 */
export const useChannels = () =>
  useResource(signal => api.get('/messaging/channels', { signal }), [], {
    events: ['messaging.status', 'settings.changed'],
  });

/**
 * The chat channels, each as a card, and a dialog to add one: the Chat
 * section of the Integrations page.
 *
 * @returns {Markup} The panel
 */
export const ChannelsPanel = () => {
  const messaging = useChannels();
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
    <${SectionHeader}
      description=${html`Connect WhatsApp, Telegram, Discord or Slack. Options for every channel, like progress level, approvals, attachments and voice notes, are in <a href=${href('/settings/messaging')}>Settings → Messaging</a>.`}
    >
      <button
        type="button"
        class="small primary"
        onClick=${() => setAdding(true)}
      >
        <${Icon} name="plus" />Add channel
      </button>
    <//>
    <${ErrorNotice} error=${messaging.error} retry=${messaging.reload} />
    <div class="grid wide"><${WebChatCard} /></div>
    <${Loaded}
      loading=${messaging.loading}
      skeleton=${html`<${SkeletonCard} grid="grid wide" label="Loading channels" />`}
      empty=${channels.length === 0}
      fallback=${html`<${Card}><${Empty} title="No channels yet">Add one to reach Vespiary from your phone.<//><//>`}
    >
      <div class="grid wide">
        ${channels.filter(channel => channel.platform !== 'web').map(channel => html`<${ChannelCard} channel=${channel} onChanged=${messaging.reload} onEdit=${() => navigate(integrationPath({ group: 'chat', ref: channel.id }))} />`)}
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
  const selected = location.value.query.get('person');

  useEffect(() => {
    if (channels) {
      navigate('/integrations/chat', { replace: true });
    }
  }, [channels]);

  return html`<${PeoplePanel}
    platforms=${platforms}
    selected=${selected}
    own=${html`<${LinkedAccounts} />`}
  />`;
};
