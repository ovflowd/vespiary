import { actorOf } from '../lib/approvals.mjs';
import { html } from '../lib/html.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { Badge, StateBadge } from './ui.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Identifies a token by its job or client, keeping distinct custom labels.
 *
 * @param {{ token: { label: string, scope: string | null, job?: { id: string, title: string, state: string } } }} props - Listed token
 * @returns {Markup} The label and any extra scope or purpose
 */
export const TokenLabel = ({ token: { label, scope, job } }) => {
  const jobLabel = scope?.startsWith('job:') ? scope.replace(':', ' ') : null;
  if (job) {
    const purpose = label === `${jobLabel} commit` ? 'commit' : label;

    return html`<div class="row">
        <a
          class="token-name truncate"
          href=${href(jobPath(job.id))}
          title=${`${job.title} (${job.id})`}
          >${job.title}</a
        >
        <${StateBadge} state=${job.state} />
      </div>
      ${
        purpose !== jobLabel && purpose !== job.title && purpose !== scope
          ? html`<div class="muted small">${purpose}</div>`
          : null
      }`;
  }

  if (
    scope?.startsWith('oauth:') &&
    label.startsWith('oauth:') &&
    label.endsWith(` (${scope.slice(6)})`)
  ) {
    const client = actorOf(`token:${label}`);

    return html`<div class="row">
      <span class="token-name truncate" title=${label}>${client.name}</span>
      <${Badge} plain=${true} title=${scope}>${client.role}<//>
    </div>`;
  }

  const extra = scope && scope !== label && jobLabel !== label;
  return html`<div class="token-name truncate" title=${label}>${label}</div>
    ${extra ? html`<div class="token-name truncate muted small" title=${scope}>${scope}</div>` : null}`;
};
