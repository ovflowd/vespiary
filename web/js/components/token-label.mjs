import { actorOf } from '../lib/approvals.mjs';
import { html } from '../lib/html.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { JobTitle } from './truncated-text.mjs';
import { Badge, StateBadge } from './ui.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Match the generated client label only when the token scope confirms its ID.
 *
 * @param {string | null} scope - Token scope
 * @param {string} label - Token label
 * @returns {boolean} Whether the client ID can be hidden
 */
const isClient = (scope, label) =>
  Boolean(
    scope?.startsWith('oauth:') &&
    label.startsWith('oauth:') &&
    label.endsWith(` (${scope.slice(6)})`)
  );

/**
 * Identifies a token by its job or client, keeping distinct custom labels.
 *
 * @param {{ token: { id?: string, label: string, scope: string | null, job?: { id: string, title: string, state?: string } } }} props - Listed token
 * @returns {Markup} The label and any extra scope or purpose
 */
export const TokenLabel = ({ token: { id, label, scope, job } }) => {
  const title = id ? `${label} (${id})` : label;
  const jobLabel = scope?.startsWith('job:') ? scope.replace(':', ' ') : null;
  const commit = jobLabel !== null && label === `${jobLabel} commit`;
  if (job) {
    const purpose = commit ? 'commit' : label;

    return html`<div class="job-line">
        <${JobTitle}
          class="token-name"
          description=${[job.id, id].filter(Boolean).join(' · ')}
          job=${job}
          href=${href(jobPath(job.id))}
        />
        ${job.state && html`<${StateBadge} state=${job.state} />`}
      </div>
      ${
        commit || ![jobLabel, job.title, scope].includes(label)
          ? html`<div class="muted small truncate" title=${title}>
              ${purpose}
            </div>`
          : null
      }`;
  }

  if (isClient(scope, label)) {
    const client = actorOf(`token:${label}`);

    return html`<div class="row">
      <span class="token-name truncate" title=${title}>${client.name}</span>
      <${Badge} plain=${true} title=${scope}>${client.role}<//>
    </div>`;
  }

  const extra = scope && !commit && ![scope, jobLabel].includes(label);
  return html`<div class="token-name truncate" title=${title}>${label}</div>
    ${extra ? html`<div class="token-name truncate muted small" title=${scope}>${scope}</div>` : null}`;
};
