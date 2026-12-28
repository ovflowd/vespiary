import { useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { switchChat } from '../../lib/chat/messages.mjs';
import { coarsePointer } from '../../lib/chat/preferences.mjs';
import {
  chatGeneration,
  chatMessages,
  chatOpen,
  chatSending,
  conversationId,
  conversations,
  unreadCounts,
} from '../../lib/chat/state.mjs';
import { html } from '../../lib/html.mjs';
import { ActionMenu } from '../action-menu.mjs';
import { ActionButton } from '../buttons/action-button.mjs';
import {
  confirmAction,
  DialogActions,
  Modal,
  useDialogSubmit,
} from '../dialog.mjs';
import { TextField } from '../fields/text-field.mjs';
import { SubmitForm } from '../forms/submit-form.mjs';
import { Icon } from '../icons.mjs';
import { FormError } from '../ui/form-error.mjs';
import { openConversation } from './dock.mjs';

/** @import {Markup} from '../../types.d.ts' */
/** @typedef {{id:string,title:string}} Conversation */

/**
 * Changes a conversation and shows the one the server names, ready to type in,
 * unless somebody else signed in meanwhile.
 * @param {{action:string,conversationId?:string,title?:string}} body - The change
 * @returns {Promise<void>}
 */
const change = async body => {
  const generation = chatGeneration;
  const result = await api.post('/messaging/web/conversations', body);
  if (generation !== chatGeneration) {
    return;
  }
  await switchChat(result.id);
  if (chatOpen.peek() && !coarsePointer()) {
    openConversation();
  }
};

/**
 * Clears or deletes a conversation once confirmed.
 * @param {'clear'|'delete'} action - What to do
 * @param {Conversation} current - The conversation
 * @returns {Promise<void>}
 */
const confirmChange = async (action, { id, title }) => {
  const [verb, effect] =
    action === 'clear'
      ? ['Clear', 'Its messages are removed for good.']
      : ['Delete', 'The conversation and its messages are removed for good.'];
  const confirmed = await confirmAction({
    title: `${verb} “${title}”?`,
    body: `${effect} The orchestrator keeps the requests they became, and their answers no longer show here.`,
    confirmLabel: verb,
    danger: true,
  });
  if (confirmed) {
    await change({ action, conversationId: id });
  }
};

/**
 * The conversations, each with the answers not read yet.
 * @param {{selected:string,disabled:boolean}} props - The one shown
 * @returns {Markup} The select
 */
const ConversationPicker = ({ selected, disabled }) =>
  html`<select
    aria-label="Conversation"
    value=${selected}
    disabled=${disabled}
    onChange=${(/** @type {Event} */ event) => switchChat(/** @type {HTMLSelectElement} */ (event.currentTarget).value)}
  >
    ${conversations.value.map(({ id, title }) => {
      const unread = id === selected ? 0 : unreadCounts.value[id];
      return html`<option key=${id} value=${id}>
        ${unread ? `${title} (${unread} unread)` : title}
      </option>`;
    })}
  </select>`;

/**
 * Switch, start, clear, rename and delete the person's conversations.
 * @param {{visible?:boolean}} props - Whether the panel is the live one
 * @returns {Markup} The chat controls
 */
export const ConversationControls = ({ visible }) => {
  const [renaming, setRenaming] = useState(
    /** @type {Conversation | null} */ (null)
  );
  const known = conversations.value.find(
    chat => chat.id === conversationId.value
  );
  // A new one is in the list only once it has loaded. Its controls stay.
  const current = known ?? conversations.value[0];
  if (!visible || !current) {
    return null;
  }
  const locked = chatSending.value || !known;

  return html`<div class="row control-row chat-conversations" data-size="small">
    <${ConversationPicker} selected=${current.id} disabled=${locked} />
    <${ActionButton}
      class="small"
      disabled=${locked}
      onClick=${() => change({ action: 'create' })}
      ><${Icon} name="plus" />New chat<//
    >
    <${ActionButton}
      class="small"
      opensDialog
      disabled=${locked || chatMessages.value.length === 0}
      onClick=${() => confirmChange('clear', current)}
      >Clear<//
    >
    <${ActionMenu} label="More chat actions">
      <${ActionButton}
        class="small ghost"
        opensDialog
        onClick=${() => setRenaming(current)}
        ><${Icon} name="edit" />Rename<//
      >
      <${ActionButton}
        class="small ghost danger"
        opensDialog
        disabled=${locked}
        onClick=${() => confirmChange('delete', current)}
        ><${Icon} name="trash" />Delete<//
      >
    <//>
    <${Modal}
      open=${renaming !== null}
      title="Rename chat"
      onClose=${() => setRenaming(null)}
    >
      ${renaming && html`<${RenameForm} chat=${renaming} onDone=${() => setRenaming(null)} />`}
    <//>
  </div>`;
};

/**
 * Names a conversation.
 * @param {{chat:Conversation,onDone:()=>void}} props - The conversation, and
 * what closes the dialog
 * @returns {Markup} The form
 */
const RenameForm = ({ chat, onDone }) => {
  const [title, setTitle] = useState(chat.title);
  const generation = chatGeneration;
  const submit = useDialogSubmit(
    () =>
      api.post('/messaging/web/conversations', {
        action: 'rename',
        conversationId: chat.id,
        title: title.trim(),
      }),
    () => {
      if (generation === chatGeneration) {
        conversations.value = conversations.value.map(item =>
          item.id === chat.id ? { ...item, title: title.trim() } : item
        );
      }
      onDone();
    }
  );

  return html`<${SubmitForm} submission=${submit}>
    <${TextField}
      label="Name"
      value=${title}
      onInput=${setTitle}
      required
      maxlength="80"
      error=${submit.errors.title}
    />
    <${FormError} message=${submit.error} />
    <${DialogActions}
      onCancel=${onDone}
      label="Rename"
      disabled=${!title.trim()}
    />
  <//>`;
};
