import { Card } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { href, jobPath } from '../../lib/router.mjs';

/** Summarize active review work and link to individual decisions. */
export function ReviewOverview() {
  const { data } = useResource(
    signal => api.get('/review/metrics', { signal }),
    [],
    { events: ['job.review'] }
  );
  if (!data) {
    return null;
  }
  const rounds = /** @type {number[]} */ (data.roundsToApproval);
  return html`<${Card} title="Review convergence">
    <p>${data.stuck} items stuck, ${data.converging} converging</p>
    <a href=${href('/followups')}>Review follow-ups</a>
    ${
      data.items.length > 0 &&
      html`<ul>
        ${data.items
          .slice(0, 10)
          .map(
            /** @param {any} item - Active work item */ item =>
              html` <li>
                <a href=${href(jobPath(item.id))}>${item.title}</a> ·
                ${item.status} · ${item.trend}
              </li>`
          )}
      </ul>`
    }
    ${
      data.approvalRate !== null &&
      html`<p>
        Approval rate ${Math.round(data.approvalRate * 100)}%
        ${rounds.length > 0 && ` · Mean rounds to approval ${(rounds.reduce((sum, n) => sum + n, 0) / rounds.length).toFixed(1)}`}
      </p>`
    }
  <//>`;
}
