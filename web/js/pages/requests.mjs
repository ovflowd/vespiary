import { ActionButton } from '../components/buttons.mjs';
import { openConversation } from '../components/chat/dock.mjs';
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
import { isAdmin, isProjectLimited } from '../lib/rights.mjs';
import { location, setQuery } from '../lib/router.mjs';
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
      <${ActionButton}
        class="primary"
        onClick=${openConversation}
        denied=${chatAvailable() ? undefined : 'Chat is unavailable for this account or node.'}
      >
        <${Icon} name="chat" />Message the orchestrator
      <//>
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
    <div class="request-toolbar">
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
