import { chatAvailable, chatOpen } from '../../lib/chat.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { status } from '../../lib/status.mjs';
import { Icon } from '../icons.mjs';
import { Badge, Card } from '../ui.mjs';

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
    title="Vespiary (web)"
    actions=${html`<${Badge} tone="neutral">${on ? 'Built in' : 'Off'}<//>`}
  >
    <p class="muted">
      Receive notifications and chat with the orchestrator from this dashboard.
      Anyone in People who may ask can use it; owners and approvers can attach
      files. Turn it ${on ? 'off' : 'on'} in
      <a href=${href('/settings/messaging')}>Settings → messaging</a>.
    </p>
    ${
      chatAvailable()
        ? html`<div class="row">
            <button
              type="button"
              onClick=${() => {
                chatOpen.value = true;
              }}
            >
              <${Icon} name="chat" />Open chat
            </button>
          </div>`
        : null
    }
  <//>`;
};
