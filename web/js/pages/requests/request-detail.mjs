import { computed, signal as observable } from '@preact/signals';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { CopyTime } from '../../components/exact-time.mjs';
import { CheckField } from '../../components/fields/check-field.mjs';
import { Icon } from '../../components/icons.mjs';
import { MarkdownField } from '../../components/markdown-field.mjs';
import { Markdown } from '../../components/markdown.mjs';
import { PagingFooter, useWindowedList } from '../../components/paging.mjs';
import { RequestState } from '../../components/request-state.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { Card } from '../../components/ui/card.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Time } from '../../components/ui/time.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { afterRow } from '../../lib/list-focus.mjs';
import { requestDraft } from '../../lib/request-drafts.mjs';
import {
  loadRequestReplyDraft,
  requestReplyDraftKey,
  saveRequestReplyDraft,
} from '../../lib/request-reply-drafts.mjs';
import { mayEverywhere, owesReply } from '../../lib/rights.mjs';
import { authState } from '../../lib/session.mjs';
import { toast } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { SingleView } from '../approvals/single.mjs';
import { Requester } from './request-list.mjs';

/** @import { Signal } from '@preact/signals' */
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
    return html`<p class="muted small request-empty">No replies yet.</p>`;
  }

  return html`<ol class="bar-list request-replies">
      ${items.map(
        item =>
          html`<li class="card">
            <div class="muted small">
              <${UserLink} actor=${item.by} /> ·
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

/** @typedef {{ text: string, close: boolean, busy: boolean, pendingClose?: boolean }} ReplyDraft */
/** @type {Map<string, Signal<ReplyDraft>>} */
const drafts = new Map();
const draftOwner = computed(() => {
  const user = authState.value?.user;
  return user?.person?.id ?? user?.actor;
});
draftOwner.subscribe(() => drafts.clear());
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
 * Share an editor with later visits to the same request in this session.
 * @param {string} id - Request id
 * @returns {{
 * draft: Signal<ReplyDraft>;
 * update: (changes: Partial<ReplyDraft>) => { text: string; close: boolean;
 * busy: boolean; pendingClose?: boolean
 * } }} The saved reply draft signal and its update function
 */
const replyDraft = id => {
  const owner = draftOwner.value;
  const key = owner ? requestReplyDraftKey(owner, id) : null;
  let draft = drafts.get(id);
  if (!draft) {
    const saved = key ? loadRequestReplyDraft(key) : undefined;
    draft = observable(
      /** @type {ReplyDraft} */ ({
        close: false,
        ...saved,
        text: saved?.text || requestDraft(`reply:${id}`).text,
        busy: false,
      })
    );
    drafts.set(id, draft);
  }
  /**
   * @param {Partial<ReplyDraft>} changes - Edits or submission state
   * @returns {ReplyDraft} The reply draft after applying the supplied changes
   */
  const update = changes => {
    const previous = draft.peek();
    const next = { ...previous, ...changes };
    if (
      key &&
      drafts.get(id) === draft &&
      (next.text !== previous.text || next.close !== previous.close)
    ) {
      saveRequestReplyDraft(key, next);
      if (next.text !== previous.text) {
        requestDraft(`reply:${id}`).setText(next.text);
      }
    }
    draft.value = next;
    return next;
  };
  return { draft, update };
};

const OWN_HINT =
  'You wrote this request, so your reply goes to the orchestrator as your next message. If you close the request with it, it is only saved here.';

/**
 * @param {{ source: string, personId?: string | null }} request - The request
 * @returns {boolean} Whether the viewer wrote it themself, in chat or here
 */
const isOwnRequest = ({ source, personId }) =>
  (source === 'chat' || source === 'web') &&
  Boolean(personId) &&
  personId === authState.value?.user?.person?.id;

/**
 * Preserve a draft when the thread closes while composing.
 * @param {{text:string, discard:()=>void}} props - Saved reply and discard action
 * @returns {Markup} Read-only draft
 */
const UnsentReply = ({ text, discard }) =>
  html`<div class="stack detail-footer">
    <h3>Unsent reply</h3>
    <pre>${text}</pre>
    <button type="button" onClick=${discard}>Discard draft</button>
  </div>`;

/**
 * Replies to an open request and optionally closes it.
 *
 * @param {{ id: string, readOnly?: boolean, own?: boolean, onSent: (closed: boolean) => Promise<void> | void }}
 * props - Request id, editability, whether the viewer asked it, and the
 * callback after sending
 * @returns {Markup} The form
 */
export const ReplyForm = ({ id, readOnly, own, onSent }) => {
  const { draft, update } = replyDraft(id);
  const { text, close, busy, pendingClose } = draft.value;
  /** Clears the stored reply.
   * @returns {ReplyDraft} The draft with its text and close selection cleared
   */
  const discard = () => update({ text: '', close: false });

  if (readOnly) {
    return text && html`<${UnsentReply} text=${text} discard=${discard} />`;
  }

  /** @param {SubmitEvent} event - The form's submit */
  const reply = async event => {
    event.preventDefault();

    if (draft.peek().busy || !text.trim()) {
      return;
    }

    const submitted = update({ busy: true, pendingClose: close });

    try {
      await sendReply(id, submitted);
      if (draft.peek() === submitted) {
        update({ text: '', close: false });
      }
      await onSent(submitted.close);
    } catch (error) {
      toast(/** @type {Error} */ (error).message, 'danger');
    } finally {
      update({ busy: false, pendingClose: false });
    }
  };

  return html`<form class="form detail-footer" onSubmit=${reply}>
    <${MarkdownField}
      plain
      label="Reply"
      value=${text}
      onInput=${(/** @type {string} */ value) => update({ text: value })}
      textarea=${{ disabled: pendingClose }}
      rows=${4}
      hint=${own ? OWN_HINT : 'Delivered to where the request came from (same chat, DM stays DM).'}
    />
    <div class="row between">
      <${CheckField}
        label="Close the request"
        disabled=${pendingClose}
        checked=${close}
        onChange=${(/** @type {boolean} */ checked) => update({ close: checked })}
      />
      <div class="row request-actions control-row" data-size="small">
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
    </div>
  </form>`;
};

/** Where a request came from. A chat says which kind it was.
 * @type {Record<string,string>} */
const CHANNELS = {
  dm: 'a direct message',
  group: 'a group chat',
  chat: 'a chat',
  web: 'the dashboard',
  cli: 'the CLI',
  mcp: 'MCP',
};

/** @param {{data:any}} props - Request
 * @returns {Markup} Who sent it, how and when */
const Origin = ({ data }) =>
  html`<p class="muted small time-line">
    From <${Requester} item=${data} />
    <span>via ${CHANNELS[data.chatKind ?? data.source] ?? data.source} ·</span>
    <${Time} at=${data.createdAt} /> <${CopyTime} at=${data.createdAt} />
    ${data.priority > 0 && html`<${Badge} tone="warn" plain>Priority ${data.priority}<//>`}
  </p>`;

/**
 * @param {any} data - Request with its resolution
 * @returns {boolean} Whether the viewer may answer or close it
 */
const canEdit = data =>
  mayEverywhere('manage') &&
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

  return html`<${Card}
    class="request-detail"
    title=${data.title}
    actions=${actions}
  >
    <${Origin} data=${data} />
    <p><${RequestState} request=${data} forYou=${owesReply(data)} /></p>
    <div class="stack request-thread">
      <${Markdown}
        softBreaks
        source=${data.text}
        openRouteLinksInNewTab=${canReply}
      />
      ${data.escalationReason && html`<p><strong>Escalation reason</strong> · ${data.escalationReason}</p>`}
      ${data.approvalRef && html`<${SingleView} key=${data.approvalRef} reference=${data.approvalRef} />`}
      <h3>Replies</h3>
      <${Replies}
        key=${data.id}
        replies=${data.replies}
        openRouteLinksInNewTab=${canReply}
      />
    </div>
    ${
      closed
        ? html`<div class="row between detail-footer">
            <p class="muted small">
              Closed${data.closedAt ? html` <${Time} at=${data.closedAt} />` : null}${data.closedBy ? html` by <${UserLink} actor=${data.closedBy} />` : ''}.${editable ? ' Reopen it to reply.' : ''}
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
      mayEverywhere('manage') &&
      html`<${ReplyForm}
        key=${data.id}
        id=${data.id}
        readOnly=${!canReply}
        own=${isOwnRequest(data)}
        onSent=${onReplied}
      />`
    }
  <//>`;
};

/**
 * One request, loaded and kept current.
 *
 * @param {{ id: string, onChanged: () => Promise<void> }} props - The request, and what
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
    const focus = afterRow('.request-row', id, 'a.request-link');
    await request.reload();
    await onChanged();
    focus();
  };
  /** Closes the request without replying. */
  const closeRequest = async () => {
    await api.post(`/requests/${encodeURIComponent(id)}/close`, {});
    toast('Request closed.', 'ok');
    await changed();
  };
  /** Reopens a closed request. */
  const reopenRequest = async () => {
    await api.post(`/requests/${encodeURIComponent(id)}/reopen`, {});
    toast('Request reopened.', 'ok');
    await changed();
  };

  if (request.loading) {
    return html`<${SkeletonCard} label="Loading request" />`;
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
    onReplied=${changed}
  />`;
};
