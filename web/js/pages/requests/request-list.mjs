import { Icon } from '../../components/icons.mjs';
import { RequestState } from '../../components/request-state.mjs';
import { TruncatedText } from '../../components/truncated-text.mjs';
import { Time } from '../../components/ui.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { api } from '../../lib/api.mjs';
import { useBulk } from '../../lib/bulk.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { previewLink } from '../../lib/job-references.mjs';
import { owesReply } from '../../lib/rights.mjs';
import { href, location } from '../../lib/router.mjs';

const groups = [
  ['blocker', 'Blockers', 'alert'],
  ['approval', 'Approvals', 'approvals'],
  ['question', 'Questions', 'question'],
  ['info', 'Information', 'info'],
];

/** Resolve the title through the same visibility checks as the job page.
 * @param {{id:string, actor:string}} props - Posting job
 */
const JobRequester = ({ id, actor }) => {
  const path = `/jobs/${encodeURIComponent(id)}`;
  const job = useResource(
    signal => api.get(`/jobs/${encodeURIComponent(id)}`, { signal }),
    [id]
  );
  const title = job.data?.title ? `job: ${job.data.title}` : 'Job';
  const label = actor ? `${title} · ${actor}` : title;
  return html`<${TruncatedText} composite text=${label}
    >${previewLink(
      id,
      html`<a class="request-person" href=${href(path)}>
        <${Icon} name="robot" /><span class="truncate">${label}</span></a
      >`
    )}<//
  >`;
};

/** @param {{item:any}} props - Recorded poster and delivery channel */
export const Requester = ({ item }) => {
  const raw = item.fromLabel ?? '';
  const id = item.jobId;
  if (id) {
    return html`<${JobRequester} key=${id} id=${id} actor=${raw} />`;
  }
  return html`<span class="request-person">
    <${UserLink}
      personId=${item.personId}
      actor=${raw}
      displayOnly=${item.source === 'mcp'}
      at=${item.createdAt}
      name=${raw || 'Unknown'}
      via=${item.source}
    />
  </span>`;
};

/** @param {KeyboardEvent} event - Move across section boundaries */
const move = event => {
  if (!['ArrowDown', 'ArrowUp'].includes(event.key)) {
    return;
  }
  const root = /** @type {HTMLElement} */ (event.currentTarget);
  const rows = Array.from(root.querySelectorAll('a.request-link'));
  const index = rows.indexOf(/** @type {Element} */ (event.target));
  if (index < 0) {
    return;
  }
  event.preventDefault();
  const next = rows[index + (event.key === 'ArrowDown' ? 1 : -1)];
  if (next instanceof HTMLElement) {
    next.focus();
  }
};

/** @param {any[]} items - Visible requests
 * @param {string} status - Group
 * @param {number} total - All matching requests */
function useRequestSelection(items, status, total) {
  return useBulk(
    'requests',
    {
      items,
      key: status,
      total,
      next: items.length < total ? '0' : null,
      /** @param {string} cursor - Offset
       * @param {AbortSignal} signal - Selection cancellation */
      read: async (cursor, signal) => {
        const page = await api.get(
          `/requests?group=${status}&limit=1000&offset=${cursor}`,
          { signal }
        );
        const end = Number(cursor) + page.requests.length;
        return {
          items: page.requests,
          next: end < page.total ? String(end) : null,
        };
      },
    },
    i => i.id,
    i => i.title
  );
}
/** @param {{items:any[],total?:number,status:string,selected?:string}} props - One server page */
export const RequestList = ({
  items,
  selected,
  status,
  total = items.length,
}) => {
  const query = location.value.query;
  const bulk = useRequestSelection(items, status, total);
  return html`${bulk.bar()}
    <div class="request-list" onKeyDown=${move}>
      ${groups.map(([kind, label, icon]) => {
        const rows = items.filter(item => (item.kind ?? 'question') === kind);
        if (!rows.length) {
          return null;
        }
        return html`<section key=${kind}>
          <h2>${label}<span aria-hidden="true">${rows.length}</span></h2>
          <ul aria-label=${`${label} · ${status}`}>
            ${rows.map(
              item =>
                html`<li key=${item.id} class="request-row" data-row=${item.id}>
                  <span class="request-kind" data-kind=${kind}
                    ><${Icon} name=${icon}
                  /></span>
                  <div class="request-line">
                    ${bulk.check(item)}
                    <${TruncatedText} composite text=${item.title}
                      ><a
                        class="request-link"
                        href=${href(`/requests/${item.id}${query.size ? `?${query}` : ''}`)}
                        aria-current=${item.id === selected ? 'page' : undefined}
                      >
                        <span
                          class="request-title truncate"
                          data-needs-reply=${String(owesReply(item) && item.waitingOn === 'human')}
                          >${item.title}</span
                        >
                      </a><//
                    >
                    <${RequestState}
                      compact
                      request=${item}
                      forYou=${owesReply(item)}
                    />
                  </div>
                  <div class="request-line muted small">
                    <${Requester} item=${item} />
                    <span class="truncate">${item.text}</span>
                    <${Time} at=${item.updatedAt} />
                  </div>
                </li>`
            )}
          </ul>
        </section>`;
      })}
    </div>`;
};
