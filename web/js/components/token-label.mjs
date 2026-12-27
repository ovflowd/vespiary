import { actorOf } from '../lib/actors.mjs';
import { html } from '../lib/html.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { JobTitle, TruncatedText } from './truncated-text.mjs';
import { Badge } from './ui/badge.mjs';
import { StateBadge } from './ui/state-badge.mjs';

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
 * @param {{ token: { label: string, scope: string | null, job?: { id: string, title: string, state?: string, startedAt?: number|null } } }} props - Listed token
 * @returns {Markup} The label and any extra scope or purpose
 */
export const TokenLabel = ({ token: { label, scope, job } }) => {
  const jobLabel = scope?.startsWith('job:') ? scope.replace(':', ' ') : null;
  const commit = jobLabel !== null && label === `${jobLabel} commit`;
  if (job) {
    const purpose = commit ? 'commit' : label;

    return html`<div class="job-line">
        <${JobTitle}
          class="token-name"
          job=${job}
          href=${href(jobPath(job.id))}
        />
        ${job.state && html`<${StateBadge} state=${job.state} startedAt=${job.startedAt} />`}
      </div>
      ${
        commit || ![jobLabel, job.title, scope].includes(label)
          ? html`<${TruncatedText} text=${purpose}
              ><div class="muted small truncate">${purpose}</div><//
            >`
          : null
      }`;
  }

  if (isClient(scope, label)) {
    const client = actorOf(`token:${label}`);

    return html`<div class="row">
      <${TruncatedText} text=${client.name}
        ><span class="token-name truncate">${client.name}</span><//
      >
      <${Badge} plain=${true} title=${scope}>${client.role}<//>
    </div>`;
  }

  // Which runner an id belongs to is what the label says.
  const extra =
    scope &&
    !commit &&
    !scope.startsWith('runner:') &&
    ![scope, jobLabel].includes(label);
  return html`<${TruncatedText} text=${label}
      ><div class="token-name truncate">${label}</div><//
    >
    ${extra ? html`<div class="token-name truncate muted small">${scope}</div>` : null}`;
};
