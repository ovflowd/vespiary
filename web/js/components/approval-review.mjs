import { useState } from 'preact/hooks';

import { DASH, plural, reviewVerdictLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { CopyButton } from './buttons/copy-button.mjs';
import { Modal } from './dialog.mjs';
import { LogBox } from './log-box.mjs';
import { Markdown } from './markdown.mjs';
import { Badge } from './ui/badge.mjs';

/** @import { Markup } from '../types.d.ts' */
/** Keep the complete revision available without putting it in the layout.
 * @param {{head:string}} props - Commit hash
 * @returns {Markup} Markup for the copy button.
 */
export const CommitChip = ({ head }) =>
  html`<span class="approval-commit"
    ><code>${head.slice(0, 7)}</code
    ><${CopyButton}
      compact
      label=${`Copy ${head}`}
      text=${head}
      name="Copy full commit"
  /></span>`;

/** Older approvals stored only the review prompt's history lines.
 * @param {any} detail - Review evidence
 * @returns {{jobId:string,head:string,result:string,blockers:number,minors:number}[]} Rounds */
export function reviewRounds(detail) {
  if (Array.isArray(detail.rounds)) {
    return detail.rounds;
  }
  return String(detail.history ?? '')
    .split('\n')
    .flatMap(line => {
      const match =
        /^#\d+ (\S+) (\S+) (.+) \((\d+) blockers, (\d+) MINOR\)$/.exec(line);
      return match
        ? [
            {
              jobId: match[1],
              head: match[2],
              result: match[3],
              blockers: Number(match[4]),
              minors: Number(match[5]),
            },
          ]
        : [];
    });
}

/** @param {{result:string,blockers:number,minors:number}} round - Review attempt
 * @returns {string} e.g. `2 blockers, 3 minor`, or a dash without a verdict */
const findings = ({ result, blockers, minors }) =>
  [blockers && plural(blockers, 'blocker'), minors && `${minors} minor`]
    .filter(Boolean)
    .join(', ') || (/failed/i.test(result) ? DASH : 'None');

/**
 * @param {{detail:any}} props - Review evidence
 * @returns {Markup} Markup for the commit chip.
 */
function RoundTable({ detail }) {
  const rounds = reviewRounds(detail);
  const complete =
    Array.isArray(detail.rounds) ||
    rounds.length === String(detail.history ?? '').split('\n').length;
  return html`${
      detail.head &&
      html`<div class="approval-line">
        Commit <${CommitChip} head=${detail.head} />
      </div>`
    }<strong>Review rounds</strong> ${
      rounds.length > 0 && complete
        ? html`<table class="small approval-rounds">
            <thead>
              <tr>
                ${['Round', 'Result', 'Findings'].map(label => html`<th scope="col">${label}</th>`)}
              </tr>
            </thead>
            <tbody>
              ${rounds.map(
                (r, i) =>
                  html`<tr>
                    <th scope="row">
                      <a href=${href(jobPath(r.jobId))}>Round ${i + 1}</a>
                    </th>
                    <td><${Badge}>${reviewVerdictLabel(r.result)}<//></td>
                    <td>${findings(r)}</td>
                  </tr>`
              )}
            </tbody>
          </table>`
        : html`<pre>${detail.history}</pre>`
    }`;
}

/**
 * @param {{detail:any}} props - Review evidence
 * @returns {Markup} Markup for “Latest report”.
 */
export function ReviewDetails({ detail }) {
  return html`<${RoundTable} detail=${detail} /> ${
      detail.rootCauses?.length > 0 &&
      html`<strong>Consolidated root causes</strong>
        <pre>${detail.rootCauses.join('\n')}</pre>`
    }
    ${
      detail.report &&
      html`<strong>Latest report</strong>
        <div
          class="approval-scroll"
          role="region"
          tabindex="0"
          aria-label="Latest report"
        >
          <${Markdown} lazy openRouteLinksInNewTab source=${detail.report} />
        </div>`
    }
    ${
      detail.minors?.length > 0 &&
      html`<strong>Minor findings</strong>
        <pre>${detail.minors.join('\n\n')}</pre>`
    }`;
}

/**
 * @param {{approval:any}} props - Raw evidence
 * @returns {Markup} Markup for “Copy JSON”.
 */
const RawDetail = ({ approval }) => {
  const [open, setOpen] = useState(false);
  const text = open ? JSON.stringify(approval.detail, null, 2) : '';
  return html`<button
      type="button"
      class="small ghost"
      onClick=${() => setOpen(true)}
    >
      Raw details
    </button>
    ${open && html`<${Modal} open title=${`Raw details · ${approval.ref}`} onClose=${() => setOpen(false)} actions=${html`<${CopyButton} text=${text} label="Copy JSON" />`}><${LogBox} label="Approval JSON" text=${text} /><//>`}`;
};

/**
 * @param {{approval:any}} props - Command or tool inputs, and underlying request data
 * @returns {Markup} Markup for “Command”, or no content when hidden.
 */
export function Evidence({ approval: a }) {
  return html`
    ${
      typeof a.detail?.command === 'string' &&
      html`<strong>Command</strong>
        <${LogBox} label="Command" text=${a.detail.command} />`
    }
    ${
      a.kind === 'mcp-server' &&
      a.detail?.tool &&
      html`${
          a.detail.description !== a.summary &&
          html`<strong>Untrusted tool description</strong>
            <p>${a.detail.description}</p>`
        }
        <strong>Arguments</strong>
        <pre>${JSON.stringify(a.detail.arguments, null, 2)}</pre>`
    }
    ${isAdmin() && a.detail && Object.keys(a.detail).length > 0 && html`<${RawDetail} approval=${a} />`}
  `;
}
