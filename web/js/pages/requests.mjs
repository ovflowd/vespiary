import { useState } from 'preact/hooks';

import { ActionButton } from '../components/buttons.mjs';
import { Modal } from '../components/dialog.mjs';
import { FormActions, SelectField, TextField } from '../components/fields.mjs';
import { Icon } from '../components/icons.mjs';
import { readPage, usePagination } from '../components/pagination.mjs';
import { RequestState } from '../components/request-state.mjs';
import { Skeleton } from '../components/skeleton.mjs';
import { Tabs } from '../components/tabs.mjs';
import {
  Card,
  Empty,
  ErrorNotice,
  Loaded,
  PageHeader,
} from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { truncate } from '../lib/format.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { requestDraft } from '../lib/request-drafts.mjs';
import { deniedReason, isAdmin, isProjectLimited } from '../lib/rights.mjs';
import { href, location, navigate, setQuery } from '../lib/router.mjs';
import { status as dashboardStatus } from '../lib/status.mjs';
import { toast } from '../lib/toast.mjs';
import { RequestBacklog } from './requests/request-backlog.mjs';
import { RequestDetail } from './requests/request-detail.mjs';

/** @import { Markup } from '../types.d.ts' */

/** Characters of a request's text shown in the list. */
const PREVIEW_CHARS = 100;

const QUEUE_TABS = [
  { id: 'waiting', label: 'Waiting' },
  { id: 'human', label: 'Needs you' },
  { id: 'agent', label: 'Orchestrator' },
  { id: 'answered', label: 'Answered' },
  { id: 'closed', label: 'Closed' },
];
const WAITING = new Set(['waiting', 'human', 'agent']);

/**
 * The requests of one status, each linking to its conversation.
 *
 * @param {{ items: any[], status: string, selected: string | undefined }} props
 * - The requests, their status, and the open one
 * @returns {Markup} The list
 */
const Group = ({ items, status, selected }) =>
  html`<ul class="nav" aria-label=${`${status} requests`}>
    ${items.map(
      item =>
        html`<li>
          <a
            href=${href(`/requests/${item.id}${location.value.query.size ? `?${location.value.query}` : ''}`)}
            aria-current=${item.id === selected ? 'page' : undefined}
          >
            <span>
              <strong>${item.title}</strong>
              <span class="row">
                <${RequestState} request=${item} forYou=${isAdmin()} />
              </span>
              <span class="muted small">From ${item.fromLabel}</span>
              <div class="muted small">
                ${truncate(item.text, PREVIEW_CHARS)}
              </div>
            </span>
          </a>
        </li>`
    )}
  </ul>`;

const groups = [
  ['blocker', 'Blockers'],
  ['approval', 'Approvals'],
  ['question', 'Questions'],
  ['info', 'Information'],
];

/** Group each page without changing its server-side pagination.
 * @param {Parameters<typeof Group>[0]} props - Current page
 */
export const RequestList = props =>
  html`${groups.map(([kind, label]) => {
    const items = props.items.filter(
      item => (item.kind ?? 'question') === kind
    );
    return items.length
      ? html`<section>
          <h2 class="small">${label}</h2>
          <${Group} ...${props} items=${items} />
        </section>`
      : null;
  })}`;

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
 * @param {{ open: boolean, onClose: () => void }} props - Whether the dialog is
 * open, and its close handler
 * @returns {Markup} The dialog
 */
const ComposeDialog = ({ open, onClose }) => {
  const { title, text, setTitle, setText, discard } = requestDraft('compose');
  /** Close the composer and discard the unsent request. */
  const discardAndClose = () => {
    discard();
    onClose();
  };
  /** Posts the request. */
  const send = async () => {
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
      toast(/** @type {Error} */ (error).message, 'danger');
    }
  };

  return html`<${Modal}
    open=${open}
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

/**
 * The button that opens the dialog for a new request, saying why when the
 * signed-in person may not post one.
 *
 * @param {{ onClick: () => void }} props - Opens the dialog
 * @returns {Markup} The button
 */
const ComposeButton = ({ onClick }) =>
  html`<${ActionButton}
    class="primary"
    onClick=${onClick}
    denied=${deniedReason('request')}
  >
    <${Icon} name="plus" />Message the orchestrator
  <//>`;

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
  const [composing, setComposing] = useState(false);
  const { list, items, anchor, footer } = useRequests(group);
  const waiting = WAITING.has(group);
  const tabs = QUEUE_TABS.map(({ id: key, label }) => ({
    id: key,
    label: `${key === 'human' && !isAdmin() ? 'Needs an owner' : label} (${list.data?.groups?.[key] ?? '–'})`,
  }));
  return html`<${PageHeader}
      title="Requests"
      description=${
        isProjectLimited()
          ? 'Your messages to the orchestrator and its answers. You see only your own, since other people’s can be about any project.'
          : 'Messages to the orchestrator from people and agents, and its answers.'
      }
    >
      ${isAdmin() && waiting && html`<${Cleanup} reload=${list.reload} />`}
      <${ComposeButton} onClick=${() => setComposing(true)} />
    <//>
    <${RequestBacklog} count=${dashboardStatus.value?.requests.behind} />
    <${Tabs}
      label="Request queue"
      value=${group}
      onChange=${selectQueue}
      tabs=${tabs}
    />
    <${RequestPanel}
      group=${group}
      id=${id}
      list=${list}
      items=${items}
      anchor=${anchor}
      footer=${footer}
    />
    <${ComposeDialog}
      open=${composing}
      onClose=${() => setComposing(false)}
    />`;
};

/**
 * @param {ReturnType<typeof useRequests> & {group:string,id?:string}} props - Selected page and thread
 */
const RequestPanel = ({ group, id, list, items, anchor, footer }) => {
  const waiting = WAITING.has(group);
  return html` <div
    role="tabpanel"
    id=${`panel-${group}`}
    aria-labelledby=${`tab-${group}`}
    tabindex="0"
  >
    ${
      waiting &&
      html`<div class="row">
        <${SelectField}
          label="Waiting for"
          value=${group}
          onChange=${selectQueue}
          options=${[
            { value: 'waiting', label: 'Anyone' },
            { value: 'agent', label: 'Orchestrator' },
            { value: 'human', label: isAdmin() ? 'Me' : 'An owner' },
          ]}
        />
      </div>`
    }
    <div class="grid pair">
      <${Card} flush=${true}>
        ${anchor}<${ErrorNotice} error=${list.error} retry=${list.reload} />
        <${Loaded}
          loading=${list.loading}
          skeleton=${html`<${Skeleton} />`}
          empty=${items.length === 0}
          fallback=${html`<${Empty} title=${waiting ? 'No waiting requests' : `No ${group} requests`} />`}
        >
          <${RequestList} items=${items} status=${group} selected=${id} />
          ${footer}
        <//>
      <//>
      <div>
        ${
          id
            ? html`<${RequestDetail} id=${id} onChanged=${list.reload} />`
            : html`<${Card}
                ><${Empty} title="Pick a request"
                  >Its conversation and a reply box appear here.<//
                ><//
              >`
        }
      </div>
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
