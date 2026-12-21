import { useState } from 'preact/hooks';

import { ActionButton, CopyButton } from '../components/buttons.mjs';
import { confirmAction } from '../components/dialog.mjs';
import { RelatedRunAgain } from '../components/job-actions.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { Card, Empty, ErrorNotice, PageHeader } from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href, jobPath } from '../lib/router.mjs';

/** @param {{id?:string}} props - Optional registry record */
export function FollowupsPage({ id }) {
  // Remount the loader when the route changes so the response shape matches.
  return html`<${FollowupsResource} key=${id ?? ''} id=${id} />`;
}

/** @param {{id?:string}} props - Optional registry record */
function FollowupsResource({ id }) {
  const [after, setAfter] = useState('');
  const [includeDismissed, setIncludeDismissed] = useState(false);
  const query = new URLSearchParams({
    dismissed: includeDismissed ? '1' : '0',
  });
  if (after) {
    query.set('after', after);
  }
  const resource = useResource(
    signal =>
      id
        ? api.get(`/followups/${encodeURIComponent(id)}`, { signal })
        : api.get(`/followups?${query}`, { signal }),
    [id, after, includeDismissed],
    { events: ['job.review'] }
  );
  const { data, loading, error, reload } = resource;
  return html`<${PageHeader} title="Review follow-ups" />
    ${
      id
        ? html`<a href=${href('/followups')}>All follow-ups</a>`
        : html` <label
            ><input
              type="checkbox"
              checked=${includeDismissed}
              onChange=${() => {
                setAfter('');
                setIncludeDismissed(!includeDismissed);
              }}
            />
            Include dismissed</label
          >`
    }
    <${ErrorNotice} error=${error} />
    ${loading && html`<${SkeletonCard} label="Loading follow-ups" />`}
    ${
      data &&
      html` <${FollowupsList}
          items=${id ? [data] : data.items}
          refresh=${reload}
        />
        ${after && html`<${ActionButton} onClick=${() => setAfter('')}>First page<//>`}
        ${data.next && html`<${ActionButton} onClick=${() => setAfter(data.next)}>Next page<//>`}`
    }`;
}

/** @param {{items:any[],refresh:()=>void,admin?:boolean}} props - One page of findings */
export function FollowupsList({ items, refresh, admin = isAdmin() }) {
  if (!items.length) {
    return html`<${Empty} title="No review follow-ups" />`;
  }
  const groups = Map.groupBy(
    items,
    item => `${item.project} · ${item.finding.class}`
  );
  return html`<div class="stack">
    ${[...groups]
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(
        ([title, group]) =>
          html` <${Card} key=${title} title=${title}>
            <ul>
              ${group.map(item => html`<${Followup} key=${item.id} item=${item} refresh=${refresh} admin=${admin} />`)}
            </ul>
          <//>`
      )}
  </div>`;
}

/** @param {{item:any,refresh:()=>void,admin:boolean}} props - Registered issue */
function Followup({ item, refresh, admin }) {
  const { finding } = item;
  const file = `${finding.location.file}:${finding.location.line}`;
  const id = encodeURIComponent(item.id);
  /** @param {'export'|'dismiss'} action - Registry action */
  const update = async action => {
    if (action === 'export') {
      const confirmed = await confirmAction({
        title: 'Create a git host issue?',
        body: 'Publish this finding to the project’s connected repository.',
        confirmLabel: 'Create issue',
      });
      if (!confirmed) {
        return;
      }
    }
    if (action === 'export') {
      await api.post(`/followups/${id}/export`, { issue: true });
    } else {
      await api.post(`/followups/${id}/dismiss`, {});
    }
    refresh();
  };
  return html`<li class="break-anywhere">
    ${item.fileUrl ? html`<a href=${item.fileUrl}>${file}</a>` : html`<strong>${file}</strong>`}
    · ${finding.severity}
    <p>${finding.suggestion}</p>
    ${finding.reproduction && html`<p>${finding.reproduction}</p>`}
    <p>Policy rule ${item.rule}</p>
    <div class="row">
      <a href=${href(jobPath(item.workId))}>Work item</a
      ><${RelatedRunAgain} id=${item.workId} />
      <a href=${href(jobPath(item.reviewId))}>Review report</a
      ><${RelatedRunAgain} id=${item.reviewId} />
      ${item.issueUrl && html`<a href=${item.issueUrl}>Exported issue</a>`}
      <${CopyButton}
        label="Copy finding"
        text=${[file, finding.suggestion, finding.reproduction].filter(Boolean).join('\n\n')}
      />
      ${admin && !item.issueUrl && !item.privateContext && html`<${ActionButton} onClick=${() => update('export')}>Create issue<//>`}
      ${admin && !item.dismissedAt && html`<${ActionButton} onClick=${() => update('dismiss')}>Dismiss<//>`}
      ${item.dismissedAt && html`<span>Dismissed</span>`}
    </div>
  </li>`;
}
