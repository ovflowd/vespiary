import { useState } from 'preact/hooks';

import { ActionButton } from '../components/buttons.mjs';
import { DialogActions, Modal } from '../components/dialog.mjs';
import { TextField } from '../components/fields.mjs';
import { Icon } from '../components/icons.mjs';
import { readPage, usePagination } from '../components/pagination.mjs';
import { Skeleton } from '../components/skeleton.mjs';
import { Tabs } from '../components/tabs.mjs';
import {
  Card,
  Empty,
  ErrorNotice,
  Loaded,
  PageHeader,
  Time,
} from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { truncate } from '../lib/format.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { deniedReason, isProjectLimited } from '../lib/rights.mjs';
import { href, location, navigate, setQuery } from '../lib/router.mjs';
import { toast } from '../lib/toast.mjs';
import { RequestDetail } from './requests/request-detail.mjs';

/** @import { Markup } from '../types.d.ts' */

/** Characters of a request's text shown in the list. */
const PREVIEW_CHARS = 100;

const STATUS_TABS = [
  { id: 'open', label: 'Open' },
  { id: 'closed', label: 'Closed' },
];

/**
 * The requests of one status, each linking to its conversation.
 *
 * @param {{ items: any[], status: string, selected: string | undefined }} props
 * - The requests, their status, and the open one
 * @returns {Markup} The list
 */
export const RequestList = ({ items, status, selected }) =>
  html`<ul class="nav" aria-label=${`${status} requests`}>
    ${items.map(
      item =>
        html`<li>
          <a
            href=${href(`/requests/${item.id}${location.value.query.size ? `?${location.value.query}` : ''}`)}
            aria-current=${item.id === selected ? 'page' : undefined}
          >
            <span>
              <strong>${item.title}</strong>${' '}
              <span class="muted small">
                · ${item.fromLabel} · <${Time} at=${item.updatedAt}
              /></span>
              <div class="muted small">
                ${truncate(item.text, PREVIEW_CHARS)}
              </div>
            </span>
          </a>
        </li>`
    )}
  </ul>`;

/**
 * Sends a new request to the orchestrator, then opens it.
 *
 * @param {{ open: boolean, onClose: () => void }} props - Whether the dialog is
 * open, and its close handler
 * @returns {Markup} The dialog
 */
const ComposeDialog = ({ open, onClose }) => {
  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('');
  /** Posts the request. */
  const send = async () => {
    try {
      const created = await api.post('/requests', {
        text: message.trim(),
        ...(title.trim() ? { title: title.trim() } : {}),
      });
      toast('Sent to the orchestrator.', 'ok');
      onClose();
      setTitle('');
      setMessage('');
      navigate(`/requests/${created.id}`);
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
      value=${message}
      onInput=${setMessage}
      multiline=${true}
      rows=${6}
      required=${true}
    />
    <${DialogActions}
      onCancel=${onClose}
      label="Send"
      disabled=${!message.trim()}
    />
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

/** @param {string} status - Open or closed */
const useRequests = status => {
  const { size, offset } = readPage(location.value.query);
  const list = useResource(
    signal =>
      api.get(`/requests?status=${status}&limit=${size}&offset=${offset}`, {
        signal,
      }),
    [status, size, offset],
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
  const status =
    location.value.query.get('status') === 'closed' ? 'closed' : 'open';
  const [composing, setComposing] = useState(false);
  const { list, items, anchor, footer } = useRequests(status);
  return html`<${PageHeader}
      title="Requests"
      description=${
        isProjectLimited()
          ? 'Your messages to the orchestrator and its answers. You see only your own, since other people’s can be about any project.'
          : 'Messages to the orchestrator from people and agents, and its answers.'
      }
    >
      <${ComposeButton} onClick=${() => setComposing(true)} />
    <//>
    <${Tabs}
      label="Request status"
      value=${status}
      onChange=${(/** @type {string} */ next) => setQuery({ page: null, status: next === 'open' ? null : next })}
      tabs=${STATUS_TABS}
    />
    <div
      class="grid pair"
      role="tabpanel"
      id=${`panel-${status}`}
      aria-labelledby=${`tab-${status}`}
    >
      <${Card} flush=${true}>
        ${anchor}<${ErrorNotice} error=${list.error} retry=${list.reload} />
        <${Loaded}
          loading=${list.loading}
          skeleton=${html`<${Skeleton} />`}
          empty=${items.length === 0}
          fallback=${html`<${Empty} title=${status === 'open' ? 'No open requests' : 'No closed requests'} />`}
        >
          <${RequestList} items=${items} status=${status} selected=${id} />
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
    <${ComposeDialog}
      open=${composing}
      onClose=${() => setComposing(false)}
    />`;
};
