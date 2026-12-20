import { Icon } from '../../components/icons.mjs';
import { RequestState } from '../../components/request-state.mjs';
import { TruncatedText } from '../../components/truncated-text.mjs';
import { Time } from '../../components/ui.mjs';
import { UserLink, initials } from '../../components/user-link.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';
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
  return html`<a class="request-person" href=${href(path)} title=${label}>
    <${Icon} name="robot" /><span class="truncate">${label}</span></a
  >`;
};

/** @param {{item:any}} props - Recorded poster and delivery channel */
export const Requester = ({ item }) => {
  const raw = item.fromLabel ?? '';
  const id = item.jobId;
  if (id) {
    return html`<${JobRequester} key=${id} id=${id} actor=${raw} />`;
  }
  const bot =
    raw.startsWith('token:') || (item.source === 'mcp' && !item.personId);
  const name = raw || 'Unknown';
  return html`<span
    class="request-person"
    title=${[name, item.source].filter(Boolean).join(' · ')}
  >
    ${bot ? html`<${Icon} name="robot" />` : !item.personId && html`<span class="avatar" aria-hidden="true">${initials(name)}</span>`}
    <span class="truncate"
      >${
        bot
          ? name
          : html`<${UserLink}
              personId=${item.personId}
              actor=${raw}
              name=${name}
              via=${item.source}
            />`
      }</span
    ></span
  >`;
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

/** @param {{items:any[],status:string,selected?:string}} props - One server page */
export const RequestList = ({ items, selected, status }) => {
  const query = location.value.query;
  return html`<div class="request-list" onKeyDown=${move}>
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
              html`<li key=${item.id} class="request-row">
                <span class="request-kind" data-kind=${kind}
                  ><${Icon} name=${icon}
                /></span>
                <div class="request-line">
                  <${TruncatedText} composite text=${item.title}
                    ><a
                      class="request-link"
                      href=${href(`/requests/${item.id}${query.size ? `?${query}` : ''}`)}
                      aria-current=${item.id === selected ? 'page' : undefined}
                    >
                      <span
                        class="request-title truncate"
                        data-needs-reply=${String(isAdmin() && item.waitingOn === 'human')}
                        >${item.title}</span
                      >
                    </a><//
                  >
                  <${RequestState}
                    compact
                    request=${item}
                    forYou=${isAdmin()}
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
