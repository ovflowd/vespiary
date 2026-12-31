import { toggleChat } from '../../lib/chat/preferences.mjs';
import { chatAvailable } from '../../lib/chat/state.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { status } from '../../lib/status.mjs';
import { Icon } from '../icons.mjs';
import { Badge } from '../ui/badge.mjs';
import { Card } from '../ui/card.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The dashboard's own chat among the chat channels: built in, nothing to
 * connect, and opened from here.
 *
 * @returns {Markup} The card
 */
export const WebChatCard = () => {
  const on = status.value?.chat?.enabled ?? true;

  return html`<${Card}
    title="Dashboard chat"
    actions=${html`<${Badge} tone="neutral">${on ? 'Built in' : 'Off'}<//>`}
  >
    <p class="muted">
      Receive notifications and chat with the orchestrator from this dashboard.
      Anyone in People who may ask can use it; owners, approvers and people
      whose group may approve can attach files. Turn it ${on ? 'off' : 'on'} in
      <a href=${href('/settings/messaging')}>Settings → Messaging</a>.
    </p>
    ${
      chatAvailable()
        ? html`<div class="row">
            <button
              type="button"
              onClick=${() => {
                toggleChat(true);
              }}
            >
              <${Icon} name="chat" />Open chat
            </button>
          </div>`
        : null
    }
  <//>`;
};
