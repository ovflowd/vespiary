import { useState } from 'preact/hooks';

import { ActionButton } from '../components/buttons/action-button.mjs';
import { openConversation } from '../components/chat/dock.mjs';
import { Modal } from '../components/dialog.mjs';
import { FormActions } from '../components/fields/form-actions.mjs';
import { TextField } from '../components/fields/text-field.mjs';
import { FilteredEmpty } from '../components/filtered-empty.mjs';
import { Icon } from '../components/icons.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { Tabs } from '../components/tabs.mjs';
import { Toggletip } from '../components/tooltip.mjs';
import { Card } from '../components/ui/card.mjs';
import { Empty } from '../components/ui/empty.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { Loaded } from '../components/ui/loaded.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { api } from '../lib/api.mjs';
import { chatAvailable } from '../lib/chat/state.mjs';
import { plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { readPage } from '../lib/pagination.mjs';
import { composerKey, requestDraft } from '../lib/request-drafts.mjs';
import { isProjectLimited, mayEverywhere, rights } from '../lib/rights.mjs';
import { href, location, navigate, setQuery } from '../lib/router.mjs';
import { authState } from '../lib/session.mjs';
import { status as dashboardStatus } from '../lib/status.mjs';
import { toast } from '../lib/toast.mjs';
import { usePagination } from '../lib/use-pagination.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { RequestBacklog } from './requests/request-backlog.mjs';
import { RequestDetail } from './requests/request-detail.mjs';
import { RequestList } from './requests/request-list.mjs';

/** @import { Resource, Markup } from '../types.d.ts' */
/**
 * @typedef {{id: string; subject: string; status: string; actor: string;
 * [field: string]: unknown}} RequestRow
 */

export { RequestList };

/** What waits for the orchestrator is the rest of `waiting`. */
const QUEUE_TABS = [
  { id: 'waiting', label: 'Waiting' },
  { id: 'human', label: 'Needs you' },
  { id: 'answered', label: 'Answered' },
  { id: 'closed', label: 'Closed' },
];
const WAITING = new Set(['waiting', 'human']);

/**
 * @param {{reload:()=>Promise<void>}} props - Refresh after cleanup
 * @returns {Markup} The request cleanup action menu
 */
const Cleanup = ({ reload }) => {
  /** Ask the daemon to recheck the job status before closing. */
  const close = async () => {
    const { closed } = await api.post('/requests/close-obsolete', {});
    toast(`Closed ${plural(closed, 'obsolete request')}.`, 'ok');
    await reload();
  };
  return html`<${Toggletip}
    label="More actions"
    icon=${html`<${Icon} name="more" />`}
    triggerClass="icon"
    closeOnSelect
  >
    <${ActionButton} class="small ghost" onClick=${close}
      ><${Icon} name="close" />Close obsolete requests<//
    >
  <//>`;
};

/**
 * Sends a new request to the orchestrator, then opens it.
 *
 * @param {{ onClose: () => void }} props - Close handler
 * @returns {Markup} The dialog
 */
const ComposeDialog = ({ onClose }) => {
  const [key] = useState(composerKey);
  const [busy, setBusy] = useState(false);
  const { title, text, setTitle, setText, discard } = requestDraft(key);
  /** Close the composer and discard the unsent request. */
  const discardAndClose = () => {
    discard();
    onClose();
  };
  /** Posts the request. */
  const send = async () => {
    setBusy(true);
    try {
      const created = await api.post('/requests', {
        text: text.trim(),
        ...(title.trim() ? { title: title.trim() } : {}),
      });
      toast('Request sent.', 'ok');
      discard();
      onClose();
      navigate(
        `/requests/${created.id}?group=${created.waitingOn === 'none' ? 'answered' : created.waitingOn}`
      );
    } catch (error) {
      setBusy(false);
      toast(/** @type {Error} */ (error).message, 'danger');
    }
  };

  return html`<${Modal}
    open
    busy=${busy}
    title="Message the orchestrator"
    onClose=${onClose}
    onSubmit=${send}
  >
    <${TextField} label="Title (optional)" value=${title} onInput=${setTitle} />
    <${TextField}
      label="Message"
      value=${text}
      onInput=${setText}
      multiline=${true}
      rows=${6}
      required=${true}
    />
    <${FormActions}>
      ${title || text ? html`<button type="button" onClick=${discardAndClose}>Discard draft</button>` : null}
      <button type="button" onClick=${onClose}>Cancel</button>
      <button type="submit" class="primary" disabled=${!text.trim()}>
        Send
      </button>
    <//>
  <//>`;
};

/** Only a signed-in person who can post requests may open the form.
 * @returns {boolean | null | undefined} Whether the signed-in person can
 * compose a request on this node
 */
const canCompose = () =>
  authState.value?.user?.person &&
  dashboardStatus.value?.node?.leader &&
  rights.value.actions.includes('request');

/** Use the request endpoint directly when the dashboard chat is off.
 * @returns {Markup} The compose control, or null when unavailable
 */
const MessageButton = () => {
  const [open, setOpen] = useState(false);
  const direct = dashboardStatus.value?.chat?.enabled === false;
  if (direct && !canCompose()) {
    return null;
  }
  return html`<${ActionButton}
      class="primary"
      onClick=${direct ? () => setOpen(true) : openConversation}
      denied=${direct || chatAvailable() ? undefined : 'Chat is unavailable for this account or node.'}
    >
      <${Icon} name=${direct ? 'plus' : 'chat'} />Message the orchestrator
    <//>
    ${direct && open && html`<${ComposeDialog} onClose=${() => setOpen(false)} />`}`;
};

/**
 * @param {string} group - Queue tab
 * @returns {{
 * list: Resource<{requests: RequestRow[]; total: number; groups: Record<string, number>}>;
 * items: RequestRow[];
 * anchor: Markup;
 * footer: Markup
 * }} The request resource, current items, and paging controls
 */
const useRequests = group => {
  const { size, offset } = readPage(location.value.query);
  const list = useResource(
    signal =>
      api.get(`/requests?group=${group}&limit=${size}&offset=${offset}`, {
        signal,
      }),
    [group, size, offset],
    { events: ['request.*'] }
  );
  const { anchor, footer } = usePagination(list.data?.total);
  const items = list.data?.requests ?? [];
  return { list, items, anchor, footer };
};
/**
 * Messages for the orchestrator from people and agents, and the answers.
 *
 * @param {{ id?: string }} props - The open request, from `/requests/:id`
 * @returns {Markup} The page
 */
export const RequestsPage = ({ id }) => {
  const query = location.value.query;
  const asked = query.get('group') ?? query.get('status');
  const group = QUEUE_TABS.some(tab => tab.id === asked)
    ? (asked ?? 'waiting')
    : 'waiting';

  const { list, items, anchor, footer } = useRequests(group);
  const waiting = WAITING.has(group);
  return html`<div class="stack requests-page" data-open=${Boolean(id)}>
    <${PageHeader}
      title="Requests"
      description=${
        isProjectLimited()
          ? 'Your messages to the orchestrator and its answers. You see only your own, since other people’s can be about any project.'
          : 'Messages to the orchestrator from people and agents, and its answers.'
      }
    >
      <${MessageButton} />
      ${mayEverywhere('manage') && waiting && html`<${Cleanup} reload=${list.reload} />`}
    <//>
    <${RequestBacklog} count=${dashboardStatus.value?.requests.behind} />
    <${RequestToolbar} group=${group} counts=${list.data?.groups} />
    <${RequestPanel}
      group=${group}
      id=${id}
      list=${list}
      items=${items}
      anchor=${anchor}
      footer=${footer}
    />
  </div>`;
};

/**
 * @param {{group:string, counts?:Record<string,number>}} props - Active queue and totals
 * @returns {Markup} Tabs with counts for the request groups
 */
const RequestToolbar = ({ group, counts }) => {
  const tabs = QUEUE_TABS.map(({ id: key, label }) => {
    const name =
      key === 'human' && !mayEverywhere('manage') ? 'Needs an owner' : label;
    return {
      id: key,
      label: WAITING.has(key)
        ? html`${name} <span class="chip-count">${counts?.[key] ?? '–'}</span>`
        : name,
    };
  });
  return html`<div class="request-toolbar control-row">
    <${Tabs}
      label="Request queue"
      value=${group}
      onChange=${selectQueue}
      tabs=${tabs}
    />
  </div>`;
};

/**
 * @param {{group:string, counts?:Record<string,number>}} props - Active filter and queue totals
 * @returns {Markup} The empty state for the selected group
 */
const EmptyRequests = ({ group, counts }) => {
  if (group !== 'waiting') {
    return html`<${FilteredEmpty}
      title=${WAITING.has(group) ? 'No waiting requests' : `No ${group} requests`}
      onReset=${() => selectQueue('waiting')}
    />`;
  }
  const other = ['waiting', 'answered', 'closed'].find(key => counts?.[key]);
  return html`<${Empty} icon="requests" title="No waiting requests">
    <p>No request is waiting for anyone.</p>
    ${other && other !== group && html`<button type="button" class="small" onClick=${() => selectQueue(other)}>Show ${other} requests</button>`}
  <//>`;
};

/**
 * @param {ReturnType<typeof useRequests> & {group:string,id?:string}} props - Selected page and thread
 * @returns {Markup} The request list and detail pane for the selected group
 */
const RequestPanel = ({ group, id, list, items, anchor, footer }) => {
  const { query } = location.value;
  return html`<div
    role="tabpanel"
    id=${`panel-${group}`}
    aria-labelledby=${`tab-${group}`}
    tabindex="0"
  >
    <div class="grid pair">
      <${Loaded}
        loading=${list.loading}
        skeleton=${html`<${SkeletonCard} shape="list" label="Loading requests" rows=${6} class="request-list" />`}
      >
        <${Card} flush=${true}>
          ${anchor}<${ErrorNotice} error=${list.error} retry=${list.reload} />
          <${Loaded}
            empty=${items.length === 0}
            fallback=${html`<${EmptyRequests} group=${group} counts=${list.data?.groups} />`}
          >
            <${RequestList} items=${items} status=${group} selected=${id} />
            ${footer}
          <//>
        <//><//
      >
      ${
        id &&
        html`<div class="stack">
          <a
            class="request-back"
            href=${href(`/requests${query.size ? `?${query}` : ''}`)}
            ><span aria-hidden="true">‹</span> Back to requests</a
          >
          <${RequestDetail} id=${id} onChanged=${list.reload} />
        </div>`
      }
    </div>
  </div>`;
};

/**
 * @param {string} group - Selected queue
 * @returns {void} No value
 */
const selectQueue = group =>
  setQuery({
    page: null,
    status: null,
    group: group === 'waiting' ? null : group,
  });
