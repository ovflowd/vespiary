import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import { CheckField, TextField } from '../../components/fields.mjs';
import { Icon } from '../../components/icons.mjs';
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
import { setQuery } from '../../lib/router.mjs';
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
 * Replies to a request. An open one can be closed with the reply; a closed one
 * stays closed.
 *
 * @param {{ id: string, closed: boolean, onSent: (closed: boolean) => Promise<void> | void }}
 * props - The request, whether it is closed, and what to do after a reply,
 * told whether the reply closed it
 * @returns {Markup} The form
 */
export const ReplyForm = ({ id, closed, onSent }) => {
  const [text, setText] = useState('');
  const [close, setClose] = useState(false);
  const [busy, setBusy] = useState(false);
  const closing = close && !closed;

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
        close: closing,
      });
      toast(closing ? 'Replied and closed.' : 'Reply sent.', 'ok');
      setText('');
      setClose(false);
      await onSent(closing);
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
      hint=${
        closed
          ? 'Delivered to where the request came from (same chat, DM stays DM). The request stays closed unless you reopen it.'
          : 'Delivered to where the request came from (same chat, DM stays DM).'
      }
    />
    <div class=${closed ? 'row end' : 'row between'}>
      ${
        closed
          ? null
          : html`<${CheckField}
              label="Close the request"
              checked=${close}
              onChange=${setClose}
            />`
      }
      <button
        type="submit"
        class="primary"
        disabled=${busy || !text.trim()}
        aria-busy=${busy ? 'true' : undefined}
      >
        <${Icon} name="send" />Send reply
      </button>
    </div>
  </form>`;
};

/**
 * A request as GET /requests/:id returns it: who sent it, its text, the
 * replies and a reply box; Close while open, or who closed it and Reopen.
 *
 * @param
 * {{ data: any, onClose: () => Promise<void>, onReopen: () => Promise<void>, onReplied: (closed: boolean) => Promise<void> | void }}
 * props - The request, and what Close, Reopen and a reply do
 * @returns {Markup} The card
 */
export const RequestView = ({ data, onClose, onReopen, onReplied }) => {
  const closed = data.status === 'closed';
  const actions = closed
    ? html`<${StateBadge} state="closed" />${
          isAdmin()
            ? html`<${ActionButton} class="small" onClick=${onReopen}>
                <${Icon} name="refresh" />Reopen
              <//>`
            : null
        }`
    : isAdmin() &&
      html`<${ActionButton} class="small" onClick=${onClose}>Close<//>`;

  return html`<${Card} title=${data.title} actions=${actions}>
    <p class="muted small">
      From ${data.fromLabel} via
      ${data.source}${data.chatKind ? ` (${data.chatKind})` : ''} ·
      <${Time} at=${data.createdAt} />
      ${data.priority > 0 ? html` · <${Badge} tone="warn" plain=${true}>priority ${data.priority}<//>` : null}
    </p>
    ${
      closed
        ? html`<p class="muted small">
            Closed${data.closedBy ? ` by ${data.closedBy}` : ''}${
              data.closedAt ? html` · <${Time} at=${data.closedAt} />` : null
            }
          </p>`
        : null
    }
    <${Markdown} text=${data.text} />
    <hr />
    <h3>Replies</h3>
    <${Replies} replies=${data.replies} />
    ${
      isAdmin()
        ? html`<${ReplyForm}
            key=${data.id}
            id=${data.id}
            closed=${closed}
            onSent=${onReplied}
          />`
        : null
    }
  <//>`;
};

/**
 * One request, loaded and kept current.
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
    setQuery({ status: 'closed' });
    await changed();
  };
  /** @param {boolean} closed - Whether the reply closed the request */
  const replied = async closed => {
    if (closed) {
      setQuery({ status: 'closed' });
    }
    await changed();
  };
  /** Reopens a closed request. */
  const reopenRequest = async () => {
    await api.post(`/requests/${encodeURIComponent(id)}/reopen`, {});
    toast('Request reopened.', 'ok');
    setQuery({ status: null });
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

  return html`<${RequestView}
    data=${data}
    onClose=${closeRequest}
    onReopen=${reopenRequest}
    onReplied=${replied}
  />`;
};
