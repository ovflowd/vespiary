import { useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { failureText, switchChat } from '../../lib/chat/messages.mjs';
import {
  chatGeneration,
  chatSending,
  chatDraft,
  chatDraftFiles,
  conversationId,
  conversations,
  unreadCounts,
} from '../../lib/chat/state.mjs';
import { html } from '../../lib/html.mjs';
import { IconButton } from '../buttons/icon-button.mjs';
import { SelectField } from '../fields/select-field.mjs';
import { TextField } from '../fields/text-field.mjs';

/** @import {Markup} from '../../types.d.ts' */

/** @type {Record<string,string>} */
const LABELS = {
  create: 'Create',
  rename: 'Rename',
  clear: 'Clear',
  delete: 'Delete',
};

/**
 * Choose a transcript or edit it in place, including in the phone sheet.
 * @param {{visible?:boolean}} props - Live panel
 * @returns {Markup} The chat controls
 */
export const ConversationControls = ({ visible }) => {
  const [action, setAction] = useState('');
  const id = conversationId.value;
  const chats = conversations.value;
  const current = chats.find(chat => chat.id === id);
  if (!visible || !current) {
    return null;
  }
  if (action) {
    return html`<${ConversationForm}
      action=${action}
      current=${current}
      close=${() => setAction('')}
    />`;
  }
  const locked = chatSending.value;
  const draft = Boolean(chatDraft.value || chatDraftFiles.value.length);
  const options = chats.map(chat => {
    const n = unreadCounts.value[chat.id];
    return {
      value: chat.id,
      label: n ? `${chat.title} (${n} unread)` : chat.title,
    };
  });
  return html` <${SelectField}
      label="Conversation"
      value=${id}
      options=${options}
      disabled=${locked || draft}
      onChange=${switchChat}
      hint=${draft ? 'Send or remove your draft before switching chats.' : undefined}
    />
    <div class="row control-row">
      ${['create', 'rename', 'clear'].map(key => html`<button class="small" type="button" disabled=${locked || (key === 'create' && draft)} onClick=${() => setAction(key)}>${key === 'create' ? 'New chat' : LABELS[key]}</button>`)}
      <${IconButton}
        label="Delete"
        icon="trash"
        disabled=${locked || draft}
        onClick=${() => setAction('delete')}
      />
    </div>`;
};

/**
 * Name a chat or confirm removal of its messages.
 * @param {{action:string,current:{id:string,title:string},close:()=>void}} props - Selected edit
 * @returns {Markup} Editor
 */
const ConversationForm = ({ action, current, close }) => {
  const [title, setTitle] = useState(action === 'rename' ? current.title : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const naming = action === 'create' || action === 'rename';
  const locked = chatSending.value || busy;
  const id = current.id;

  /** Apply only to the session that opened the form. */
  const save = async () => {
    const generation = chatGeneration;
    setBusy(true);
    setError('');
    try {
      const result = await api.post('/messaging/web/conversations', {
        action,
        conversationId: action === 'create' ? undefined : id,
        title: naming ? title.trim() : undefined,
      });
      if (generation === chatGeneration) {
        close();
        await switchChat(result.id);
      }
    } catch (reason) {
      setError(failureText(reason));
    } finally {
      setBusy(false);
    }
  };

  const label = LABELS[action];
  return html`<form
    onSubmit=${(/** @type {Event} */ event) => {
      event.preventDefault();
      void save();
    }}
  >
    ${naming ? html`<${TextField} label="Chat name" value=${title} maxlength="80" required onInput=${setTitle} />` : html`<p class="break-anywhere">${label} “${current.title}”? Messages will disappear from chat. Requests stay open.</p>`}
    ${error && html`<p role="alert">${error}</p>`}
    <div class="row control-row">
      <button
        type="submit"
        class=${naming ? 'small' : 'small danger'}
        disabled=${locked || (naming && !title.trim())}
      >
        ${label}
      </button>
      <button type="button" class="small" disabled=${busy} onClick=${close}>
        Cancel
      </button>
    </div>
  </form>`;
};
