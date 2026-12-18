import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import { CheckField, TextField } from '../../components/fields.mjs';
import { Markdown } from '../../components/markdown.mjs';
import {
  Badge,
  Card,
  ErrorNotice,
  Loading,
  StateBadge,
  Time,
} from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The replies to a request, oldest first.
 *
 * @param {{ replies: any[] | undefined }} props - The replies
 * @returns {Markup} The list, or a note when there is none
 */
const Replies = ({ replies }) => {
  if (!replies?.length) {
    return html`<p class="muted small">No replies yet.</p>`;
  }

  return html`<ol class="bar-list">
    ${replies.map(
      item =>
        html`<li class="card">
          <div class="muted small">
            ${item.by} ·
            <${Time} at=${item.at} />${item.deliveredAt ? ' · delivered' : ''}
          </div>
          <${Markdown} text=${item.text} />
        </li>`
    )}
  </ol>`;
};

/**
 * Replies to a request, optionally closing it.
 *
 * @param {{ id: string, onSent: () => Promise<void> }} props - The request, and
 * what to do after a reply
 * @returns {Markup} The form
 */
const ReplyForm = ({ id, onSent }) => {
  const [text, setText] = useState('');
  const [close, setClose] = useState(false);
  const [busy, setBusy] = useState(false);

  /** @param {SubmitEvent} event - The form's submit */
  const reply = async event => {
    event.preventDefault();

    if (!text.trim()) {
      return;
    }

    setBusy(true);

    try {
      await api.post(`/requests/${encodeURIComponent(id)}/reply`, {
        text: text.trim(),
        close,
      });
      toast(close ? 'Replied and closed.' : 'Reply sent.', 'ok');
      setText('');
      setClose(false);
      await onSent();
    } catch (error) {
      toast(/** @type {Error} */ (error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };

  return html`<form class="form" onSubmit=${reply}>
    <${TextField}
      label="Reply"
      value=${text}
      onInput=${setText}
      multiline=${true}
      rows=${4}
      hint="Delivered to where the request came from (same chat, DM stays DM)."
    />
    <div class="row between">
      <${CheckField}
        label="Close the request"
        checked=${close}
        onChange=${setClose}
      />
      <button
        type="submit"
        class="primary"
        disabled=${busy || !text.trim()}
        aria-busy=${busy ? 'true' : undefined}
      >
        Send reply
      </button>
    </div>
  </form>`;
};

/**
 * One request: who sent it, its text, the replies and a reply box.
 *
 * @param {{ id: string, onChanged: () => void }} props - The request, and what
 * to do after a change
 * @returns {Markup} The card
 */
export const RequestDetail = ({ id, onChanged }) => {
  const request = useResource(
    signal => api.get(`/requests/${encodeURIComponent(id)}`, { signal }),
    [id],
    { events: ['request.*'] }
  );
  const data = request.data;
  /** Reloads the request and tells the list. */
  const changed = async () => {
    await request.reload();
    onChanged();
  };
  /** Closes the request without replying. */
  const closeRequest = async () => {
    await api.post(`/requests/${encodeURIComponent(id)}/close`, {});
    toast('Request closed.', 'ok');
    await changed();
  };

  if (request.loading) {
    return html`<${Loading} />`;
  }

  if (!data) {
    return html`<${ErrorNotice}
      error=${request.error}
      retry=${request.reload}
    />`;
  }

  const actions =
    data.status === 'open'
      ? isAdmin() &&
        html`<${ActionButton} class="small" onClick=${closeRequest}>Close<//>`
      : html`<${StateBadge} state="closed" />`;

  return html`<${Card} title=${data.title} actions=${actions}>
    <p class="muted small">
      From ${data.fromLabel} via
      ${data.source}${data.chatKind ? ` (${data.chatKind})` : ''} ·
      <${Time} at=${data.createdAt} />
      ${data.priority > 0 ? html` · <${Badge} tone="warn" plain=${true}>priority ${data.priority}<//>` : null}
    </p>
    <${Markdown} text=${data.text} />
    <hr />
    <h3>Replies</h3>
    <${Replies} replies=${data.replies} />
    ${isAdmin() ? html`<${ReplyForm} id=${id} onSent=${changed} />` : null}
  <//>`;
};
