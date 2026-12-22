import { useState } from 'preact/hooks';

import { ActionButton } from '../components/buttons.mjs';
import { openConversation } from '../components/chat/dock.mjs';
import { Modal } from '../components/dialog.mjs';
import { FormActions, TextField } from '../components/fields.mjs';
import { Icon } from '../components/icons.mjs';
import { FilterBar } from '../components/list-controls.mjs';
import { readPage, usePagination } from '../components/pagination.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { Tabs } from '../components/tabs.mjs';
import {
  Card,
  Empty,
  ErrorNotice,
  Loaded,
  PageHeader,
} from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { chatAvailable } from '../lib/chat.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { composerKey, requestDraft } from '../lib/request-drafts.mjs';
import { isAdmin, isProjectLimited, rights } from '../lib/rights.mjs';
import { location, navigate, setQuery } from '../lib/router.mjs';
import { authState } from '../lib/session.mjs';
import { status as dashboardStatus } from '../lib/status.mjs';
import { toast } from '../lib/toast.mjs';
import { RequestBacklog } from './requests/request-backlog.mjs';
import { RequestDetail } from './requests/request-detail.mjs';
import { RequestList } from './requests/request-list.mjs';

export { RequestList };

/** @import { Markup } from '../types.d.ts' */

const QUEUE_TABS = [
  { id: 'waiting', label: 'Waiting' },
  { id: 'human', label: 'Needs you' },
  { id: 'agent', label: 'Orchestrator' },
  { id: 'answered', label: 'Answered' },
  { id: 'closed', label: 'Closed' },
];
const WAITING = new Set(['waiting', 'human', 'agent']);

/** @param {{reload:()=>Promise<void>}} props - Refresh after cleanup */
const Cleanup = ({ reload }) => {
  /** Ask the daemon to recheck the job status before closing. */
  const close = async () => {
    const { closed } = await api.post('/requests/close-obsolete', {});
    toast(`Closed ${closed} obsolete requests.`, 'ok');
    await reload();
  };
  return html`<${ActionButton} onClick=${close}>Close all obsolete<//>`;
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

/** Only a signed-in person who can post requests may open the form. */
const canCompose = () =>
  authState.value?.user?.person &&
  dashboardStatus.value?.node?.leader &&
  rights.value.actions.includes('request');

/** Use the request endpoint directly when the dashboard chat is off. */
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

/** @param {string} group - Queue tab */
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
  return html`<${PageHeader}
      title="Requests"
      description=${
        isProjectLimited()
          ? 'Your messages to the orchestrator and its answers. You see only your own, since other people’s can be about any project.'
          : 'Messages to the orchestrator from people and agents, and its answers.'
      }
    >
      ${isAdmin() && waiting && html`<${Cleanup} reload=${list.reload} />`}
      <${MessageButton} />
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
    />`;
};

/** @param {{group:string, counts?:Record<string,number>}} props - Active queue and totals */
const RequestToolbar = ({ group, counts }) => {
  const tabs = QUEUE_TABS.map(({ id: key, label }) => ({
    id: key,
    label: `${key === 'human' && !isAdmin() ? 'Needs an owner' : label} (${counts?.[key] ?? '–'})`,
  }));
  return html`
    <div class="request-toolbar control-row">
      <${FilterBar} label="Request filters">
        <${Tabs}
          label="Request queue"
          value=${group}
          onChange=${selectQueue}
          tabs=${tabs}
        />
        ${
          WAITING.has(group) &&
          html`<div class="request-wait small muted">
            Waiting for
            <div role="group" aria-label="Waiting for">
              ${[
                ['waiting', 'Anyone'],
                ['agent', 'Orchestrator'],
                ['human', isAdmin() ? 'Me' : 'An owner'],
              ].map(
                ([key, label]) =>
                  html`<button
                    type="button"
                    aria-pressed=${String(group === key)}
                    onClick=${() => selectQueue(key)}
                  >
                    ${label} (${counts?.[key] ?? '–'})
                  </button>`
              )}
            </div>
          </div>`
        }
      <//>
    </div>
  `;
};

/** @param {{group:string, counts?:Record<string,number>}} props - Active filter and queue totals */
const EmptyRequests = ({ group, counts }) => {
  const human = isAdmin() ? 'you' : 'an owner';
  const target = group === 'human' ? human : 'the orchestrator';
  const waiting = WAITING.has(group);
  const other = ['waiting', 'answered', 'closed'].find(key => counts?.[key]);
  return html`<${Empty}
    icon="requests"
    title=${waiting ? 'No waiting requests' : `No ${group} requests`}
  >
    <p>
      ${waiting ? `No requests are waiting for ${group === 'waiting' ? 'anyone' : target}.` : `There are no requests in the ${group} queue.`}
    </p>
    ${other && other !== group && html`<button type="button" onClick=${() => selectQueue(other)}>Clear filter</button>`}
  <//>`;
};

/**
 * @param {ReturnType<typeof useRequests> & {group:string,id?:string}} props - Selected page and thread
 */
const RequestPanel = ({ group, id, list, items, anchor, footer }) => {
  const placeholder = list.loading
    ? html`<${SkeletonCard} label="" />`
    : html`<${Card}
        ><${Empty} title="Pick a request"
          >Its conversation and a reply box appear here.<//
        ><//
      >`;
  const showDetail = Boolean(list.loading || id || items.length);
  return html` <div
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
            <${RequestList}
              total=${list.data?.total}
              items=${items}
              status=${group}
              selected=${id}
            />
            ${footer}
          <//>
        <//><//
      >
      ${
        showDetail &&
        html`<div>
          ${
            id
              ? html`<${RequestDetail} id=${id} onChanged=${list.reload} />`
              : placeholder
          }
        </div>`
      }
    </div>
  </div>`;
};

/** @param {string} group - Selected queue */
const selectQueue = group =>
  setQuery({
    page: null,
    status: null,
    group: group === 'waiting' ? null : group,
  });
