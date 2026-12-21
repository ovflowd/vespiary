import { reviewVerdictLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { CopyButton } from './buttons.mjs';
import { Markdown } from './markdown.mjs';
import { Tooltip } from './tooltip.mjs';
import { Badge } from './ui.mjs';

/** Keep the complete revision available without putting it in the layout.
 * @param {{head:string}} props - Commit hash */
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

/** @param {{detail:any}} props - Review evidence */
function RoundTable({ detail }) {
  const rounds = reviewRounds(detail);
  const complete =
    Array.isArray(detail.rounds) ||
    rounds.length === String(detail.history ?? '').split('\n').length;
  return html`${detail.head && html`<div class="approval-line">Commit <${CommitChip} head=${detail.head} /></div>`}<strong
      >Review rounds</strong
    >
    ${
      rounds.length > 0 && complete
        ? html`<div
            class="approval-scroll"
            tabindex="0"
            role="region"
            aria-label="Review rounds"
          >
            <table class="small">
              <thead>
                <tr>
                  ${['Round', 'Job', 'Verdict', 'Blockers', 'Minors'].map(label => html`<th scope="col">${label}</th>`)}
                </tr>
              </thead>
              <tbody>
                ${rounds.map(
                  (r, i) =>
                    html`<tr>
                      <th scope="row">${i + 1}</th>
                      <td>
                        <${Tooltip} content=${r.jobId} toggleOnClick=${false}
                          ><a href=${href(jobPath(r.jobId))}
                            >${r.jobId.slice(-7)}</a
                          ><//
                        >
                      </td>
                      <td><${Badge}>${reviewVerdictLabel(r.result)}<//></td>
                      <td>${r.blockers}</td>
                      <td>${r.minors}</td>
                    </tr>`
                )}
              </tbody>
            </table>
          </div>`
        : html`<pre>${detail.history}</pre>`
    }`;
}

/** @param {{detail:any}} props - Review evidence */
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
      html`<strong>MINOR follow-ups</strong>
        <pre>${detail.minors.join('\n\n')}</pre>`
    }`;
}
