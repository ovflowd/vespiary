import { signal as observable } from '@preact/signals';
import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import { CheckField, TextField } from '../../components/fields.mjs';
import { Icon } from '../../components/icons.mjs';
import { Markdown } from '../../components/markdown.mjs';
import { PagingFooter, useWindowedList } from '../../components/paging.mjs';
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

/** @import { Signal } from '@preact/signals' */
/** @import { Markup } from '../../types.d.ts' */

/**
 * The replies to a request, oldest first.
 *
 * @param {{ replies: any[] | undefined }} props - The replies
 * @returns {Markup} The list, or a note when there is none
 */
const Replies = ({ replies }) => {
  const { items, paging } = useWindowedList(replies ?? []);
  if (!replies?.length) {
    return html`<p class="muted small">No replies yet.</p>`;
  }

  return html`<ol class="bar-list">
      ${items.map(
        item =>
          html`<li class="card">
            <div class="muted small">
              ${item.by} ·
              <${Time} at=${item.at} />${item.deliveredAt ? ' · delivered' : ''}
            </div>
            <${Markdown} text=${item.text} />
          </li>`
      )}
    </ol>
    ${paging ? html`<${PagingFooter} paging=${paging} />` : null}`;
};

/** @typedef {{ text: string, close: boolean, busy: boolean }} ReplyDraft */
/** @typedef {Map<string, Signal<ReplyDraft>>} ReplyDrafts */

/**
 * Sends the reply as it was when the user clicked Send.
 * @param {string} id - Request id
 * @param {ReplyDraft} draft - Submitted snapshot
 */
const sendReply = async (id, { text, close }) => {
  await api.post(`/requests/${encodeURIComponent(id)}/reply`, {
    text: text.trim(),
    close,
  });
  toast(close ? 'Replied and closed.' : 'Reply sent.', 'ok');
};

/**
 * Replies to an open request and optionally closes it.
 *
 * @param {{ id: string, drafts?: ReplyDrafts, onSent: (closed: boolean) => Promise<void> | void }}
 * props - Request id, optional inbox drafts and callback told whether the reply closed it
 * @returns {Markup} The form
 */
export const ReplyForm = ({ id, drafts, onSent }) => {
  const [draft] = useState(
    () => drafts?.get(id) ?? observable({ text: '', close: false, busy: false })
  );
  const { text, close, busy } = draft.value;

  /** @param {Partial<ReplyDraft>} changes - Edits or submission state
   * @returns {ReplyDraft} New snapshot */
  const update = changes => {
    const next = { ...draft.peek(), ...changes };
    draft.value = next;
    if (next.text || next.close || next.busy) {
      drafts?.set(id, draft);
    } else {
      drafts?.delete(id);
    }
    return next;
  };

  /** @param {SubmitEvent} event - The form's submit */
  const reply = async event => {
    event.preventDefault();

    if (!text.trim()) {
      return;
    }

    const submitted = update({ busy: true });

    try {
      await sendReply(id, submitted);
      // Each edit replaces the snapshot, even in a reopened copy of the form.
      if (draft.peek() === submitted) {
        update({ text: '', close: false });
      }
      await onSent(submitted.close);
    } catch (error) {
      toast(/** @type {Error} */ (error).message, 'danger');
    } finally {
      update({ busy: false });
    }
  };

  return html`<form class="form" onSubmit=${reply}>
    <${TextField}
      label="Reply"
      value=${text}
      onInput=${(/** @type {string} */ value) => update({ text: value })}
      multiline=${true}
      rows=${4}
      hint="Delivered to where the request came from (same chat, DM stays DM)."
    />
    <div class="row between">
      <${CheckField}
        label="Close the request"
        checked=${close}
        onChange=${(/** @type {boolean} */ checked) => update({ close: checked })}
      />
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
    ? html`<${StateBadge} state="closed" />`
    : isAdmin() &&
      html`<${ActionButton} class="small" onClick=${onClose}>Close<//>`;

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
    <${Replies} key=${data.id} replies=${data.replies} />
    ${
      closed
        ? html`<div class="row between">
            <p class="muted small">
              Closed${data.closedAt ? html` <${Time} at=${data.closedAt} />` : null}${data.closedBy ? ` by ${data.closedBy}` : ''}.${isAdmin() ? ' Reopen it to reply.' : ''}
            </p>
            ${
              isAdmin() &&
              html`<${ActionButton} onClick=${onReopen}>
                <${Icon} name="refresh" />Reopen
              <//>`
            }
          </div>`
        : isAdmin() &&
          html`<${ReplyForm}
            key=${data.id}
            id=${data.id}
            onSent=${onReplied}
          />`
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
    setQuery({ page: null, status: 'closed' });
    await changed();
  };
  /** @param {boolean} closed - Whether the reply closed the request */
  const replied = async closed => {
    if (closed) {
      setQuery({ page: null, status: 'closed' });
    }
    await changed();
  };
  /** Reopens a closed request. */
  const reopenRequest = async () => {
    await api.post(`/requests/${encodeURIComponent(id)}/reopen`, {});
    toast('Request reopened.', 'ok');
    setQuery({ page: null, status: null });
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
