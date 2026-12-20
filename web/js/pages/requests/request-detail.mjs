import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import { CheckField } from '../../components/fields.mjs';
import { Icon } from '../../components/icons.mjs';
import { MarkdownField } from '../../components/markdown-field.mjs';
import { Markdown } from '../../components/markdown.mjs';
import { PagingFooter, useWindowedList } from '../../components/paging.mjs';
import { RequestState } from '../../components/request-state.mjs';
import {
  Badge,
  Card,
  ErrorNotice,
  Loading,
  Time,
} from '../../components/ui.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { requestDraft } from '../../lib/request-drafts.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { setQuery } from '../../lib/router.mjs';
import { toast } from '../../lib/toast.mjs';
import { SingleView } from '../approvals/single.mjs';
import { Requester } from './request-list.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The replies to a request, oldest first.
 *
 * @param {{ replies: any[] | undefined, openRouteLinksInNewTab: boolean }} props - Replies and navigation policy
 * @returns {Markup} The list, or a note when there is none
 */
const Replies = ({ replies, openRouteLinksInNewTab }) => {
  const { items, paging } = useWindowedList(replies ?? []);
  if (!replies?.length) {
    return html`<p class="muted small">No replies yet.</p>`;
  }

  return html`<ol class="bar-list">
      ${items.map(
        item =>
          html`<li class="card">
            <div class="muted small">
              <${UserLink} at=${item.at} actor=${item.by} /> ·
              <${Time} at=${item.at} />${item.deliveredAt ? ' · delivered' : ''}
            </div>
            <${Markdown}
              softBreaks
              source=${item.text}
              openRouteLinksInNewTab=${openRouteLinksInNewTab}
            />
          </li>`
      )}
    </ol>
    ${paging ? html`<${PagingFooter} paging=${paging} />` : null}`;
};

/**
 * Replies to an open request and optionally closes it.
 *
 * @param {{ id: string, readOnly?: boolean, onSent: (closed: boolean) => Promise<void> | void }}
 * props - The request id and a callback told whether the reply closed it
 * @returns {Markup} The form
 */
export const ReplyForm = ({ id, onSent, readOnly }) => {
  const { text, setText, discard } = requestDraft(`reply:${id}`);
  const [close, setClose] = useState(false);
  const [busy, setBusy] = useState(false);

  if (readOnly) {
    return (
      text &&
      html`<h3>Unsent reply</h3>
        <pre>${text}</pre>
        <button type="button" onClick=${discard}>Discard draft</button>`
    );
  }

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
      discard();
      setClose(false);
      await onSent(close);
    } catch (error) {
      toast(/** @type {Error} */ (error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };

  return html`<form class="form" onSubmit=${reply}>
    <${MarkdownField}
      softBreaks
      label="Reply"
      value=${text}
      onInput=${setText}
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
        <${Icon} name="send" />Send reply
      </button>
      ${text && html`<button type="button" onClick=${discard}>Discard draft</button>`}
    </div>
  </form>`;
};

/** @param {any} data - Request with its resolution */
const canEdit = data =>
  isAdmin() &&
  !data.approvalRef &&
  data.closeReason !== 'info' &&
  data.closeReason !== 'obsolete';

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
  const editable = canEdit(data);
  const canReply = !closed && editable;
  const actions =
    canReply &&
    html`<${ActionButton} class="small" onClick=${onClose}>Close<//>`;

  return html`<${Card} title=${data.title} actions=${actions}>
    <p class="muted small">
      From <${Requester} item=${data} /> via
      ${data.source}${data.chatKind ? ` (${data.chatKind})` : ''} ·
      <${Time} at=${data.createdAt} />
      ${data.priority > 0 ? html` · <${Badge} tone="warn" plain=${true}>priority ${data.priority}<//>` : null}
    </p>
    <p><${RequestState} request=${data} forYou=${isAdmin()} /></p>
    <${Markdown}
      softBreaks
      source=${data.text}
      openRouteLinksInNewTab=${canReply}
    />
    ${data.escalationReason && html`<p><strong>Escalation reason</strong> · ${data.escalationReason}</p>`}
    ${data.approvalRef && html`<${SingleView} key=${data.approvalRef} reference=${data.approvalRef} />`}
    <hr />
    <h3>Replies</h3>
    <${Replies}
      key=${data.id}
      replies=${data.replies}
      openRouteLinksInNewTab=${canReply}
    />
    ${
      closed
        ? html`<div class="row between">
            <p class="muted small">
              Closed${data.closedAt ? html` <${Time} at=${data.closedAt} />` : null}${data.closedBy ? html` by <${UserLink} at=${data.closedAt} actor=${data.closedBy} />` : ''}.${editable ? ' Reopen it to reply.' : ''}
            </p>
            ${
              editable &&
              html`<${ActionButton} onClick=${onReopen}>
                <${Icon} name="refresh" />Reopen
              <//>`
            }
          </div>`
        : null
    }
    ${
      isAdmin() &&
      html`<${ReplyForm}
        key=${data.id}
        id=${data.id}
        readOnly=${!canReply}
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
    setQuery({ page: null, status: null, group: 'closed' });
    await changed();
  };
  /** Move to the answered queue after replying. */
  const replied = async () => {
    setQuery({ page: null, status: null, group: 'answered' });
    await changed();
  };
  /** Reopens a closed request. */
  const reopenRequest = async () => {
    await api.post(`/requests/${encodeURIComponent(id)}/reopen`, {});
    toast('Request reopened.', 'ok');
    setQuery({ page: null, status: null, group: null });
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
