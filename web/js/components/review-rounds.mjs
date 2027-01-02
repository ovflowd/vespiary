import { useState } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { roundLabel, findingKey } from '../lib/review-history.mjs';
import { findingRows, findingUrl, sentence } from '../lib/review-rounds.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { CopyButton } from './buttons/copy-button.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { Modal } from './dialog.mjs';
import { Disclosure } from './disclosure.mjs';
import { Icon } from './icons.mjs';
import { RelatedRunAgain } from './job-actions.mjs';
import { inlineMarkdown, Markdown } from './markdown.mjs';
import { SpawnAction } from './relations.mjs';
import { Timeline } from './timeline.mjs';
import { Tooltip } from './tooltip.mjs';
import { Badge } from './ui/badge.mjs';
import { Card } from './ui/card.mjs';

/** @import { Markup } from '../types.d.ts' */
const FINDINGS_PER_ROUND = 4;

/**
 * @param {{root?:string|null,open:boolean,onToggle:()=>void}} props - Link to the root job or open the rounds here
 * @returns {Markup} Review history controls
 */
export const ReviewRoundControl = ({ root, open, onToggle }) => {
  const view = 'View rounds';
  return root
    ? html`<${Tooltip} content=${view} toggleOnClick=${false}>
          <a
            class="button ghost small icon"
            aria-label=${view}
            href=${href(`${jobPath(root)}?rounds`)}
            ><${Icon} name="clock"
          /></a> <//
        ><${RelatedRunAgain} id=${root} />`
    : html`<${IconButton}
        icon="clock"
        label=${open ? 'Hide rounds' : view}
        aria-controls="review-history"
        expanded=${open}
        onClick=${onToggle}
      />`;
};

/**
 * @param {{sha:string}} props - Review target
 * @returns {Markup} Markup for “Copy commit”.
 */
export const ReviewCommit = ({ sha }) =>
  html`<code>${sha.slice(0, 7)}</code
    ><${CopyButton} compact text=${sha} label="Copy commit" />`;

/**
 * @param {{id:string,item?:any}} props - A single follow-up or known failed check
 * @returns {Markup} Markup for the review follow.
 */
const FollowUp = ({ id, item }) =>
  html`<a
    class="review-follow"
    href=${href(`/followups/${encodeURIComponent(id)}`)}
    ><${Badge} plain tone="info"
      >${item?.class === 'failing-check' && !item.blocks ? 'Known problem' : 'Filed follow-up'}
      · ${id.slice(0, 8)}<//
    ></a
  >`;

/**
 * @param {{item:any}} props - Evidence supplied by the structured review
 * @returns {Markup} Markup for the markdown.
 */
function Evidence({ item }) {
  return html`<div>
      <strong>Explanation</strong>
      ${item.explanation ? html`<${Markdown} source=${item.explanation} />` : html`<p>${sentence(item.severity)} severity in ${item.location.component ?? item.location.file} · ${item.reachable} · ${item.origin.replaceAll('-', ' ')}</p>`}
    </div>
    <strong>Reproduction</strong
    ><${Markdown} source=${item.reproduction ?? 'Unavailable'} />
    <strong>Suggestion</strong><${Markdown} source=${item.suggestion} />`;
}

/** @param {any} job - Work item
 * @param {any} round - Saved review
 * @param {{position:number}} row - Finding row
 * @returns {boolean | undefined} Whether the check passes for finding row.
 */
const filedKey = (job, round, row) =>
  job?.followUps?.some(
    (/** @type {any} */ related) =>
      related.findingKey === findingKey(round, row.position)
  );

/**
 * @param {{job:any,round:any,row:ReturnType<typeof findingRows>['rows'][number]}} props - Open finding
 * @returns {Markup} Markup for the spawn action, or no content when hidden.
 */
const SpawnFinding = ({ job, round, row }) =>
  !row.followUp && !filedKey(job, round, row)
    ? html`<${SpawnAction}
        job=${job}
        findingKey=${findingKey(round, row.position)}
        finding=${`${row.text}\nReview #${round.reviewId}`}
      />`
    : null;

/**
 * @param {{row:ReturnType<typeof findingRows>['rows'][number],round:any,job?:any,commitRoot?:string}} props - One finding
 * @returns {Markup} Markup for the disclosure.
 */
function Finding({ row, round, job, commitRoot }) {
  const { item, blocker, title, paths, body, text, response } = row;

  const label = html`<span class="row review-summary">
    <${Badge} tone=${blocker ? 'danger' : 'neutral'} plain
      >${blocker ? 'Blocker' : 'Minor'}<//
    >
    <span>${inlineMarkdown(title)}</span>
  </span>`;
  return html`<div class="review-finding">
    <${Disclosure} label=${label}>
      ${
        item?.class
          ? html`<${Evidence} item=${item} />`
          : body && html`<${Markdown} source=${body} />`
      }
      ${item?.blocking && !blocker && html`<p>Downgraded by policy · ${item.rule}</p>`}
      ${response && html`<p>${response.id} ${response.status} · ${response.detail}</p>`}
      <div class="row control-row" data-size="small">
        <${CopyButton}
          text=${text}
          label=${blocker ? 'Copy blocker' : 'Copy for issue'}
        />
        ${job && html`<${SpawnFinding} job=${job} row=${row} round=${round} />`}
      </div>
    <//>
    ${paths.map(path => {
      const url = findingUrl(path, commitRoot, round.head ?? round.reviewedSha);
      const code = html`<code class="small">${path}</code>`;
      return url ? html`<a href=${url}>${code}</a>` : code;
    })}
    ${row.followUp ? html`<${FollowUp} id=${row.followUp} item=${row.item} />` : html`<span class="small muted">${filedKey(job, round, row) ? 'Follow-up filed' : row.status}</span>`}
  </div>`;
}

/** @typedef {{rows:ReturnType<typeof findingRows>['rows'],round:any,job?:any,commitRoot?:string}} FindingsProps */

/**
 * @param {FindingsProps} props - Findings and their review context
 * @returns {Markup} The finding rows.
 */
const Findings = ({ rows, ...context }) =>
  rows.map(row => html`<${Finding} row=${row} ...${context} />`);

/**
 * @param {FindingsProps & {label:string}} props - Findings left out of the round preview
 * @returns {Markup} The button and dialog for the remaining findings.
 */
function MoreFindings({ label, ...findings }) {
  // Mount on first use, then keep each finding's follow-up draft on close.
  const [dialog, setDialog] = useState('unopened');
  return html`<div>
    <button
      type="button"
      class="ghost small"
      aria-haspopup="dialog"
      onClick=${() => setDialog('open')}
    >
      Show ${findings.rows.length} more
    </button>
    <${Modal}
      open=${dialog === 'open'}
      keepMounted=${dialog !== 'unopened'}
      title=${`More findings in ${label.toLowerCase()}`}
      onClose=${() => setDialog('closed')}
    >
      <div><${Findings} ...${findings} /></div>
    <//>
  </div>`;
}

/**
 * @param {{round:any,next:any,label:string,commitRoot?:string,job?:any}} props - Saved review attempt
 * @returns {Markup} Markup for the card.
 */
function Attempt({ round, next, label, commitRoot, job }) {
  const { rows, links } = findingRows(round, next);
  const remaining = rows.slice(FINDINGS_PER_ROUND);
  const context = { round, commitRoot, job };
  const approved = round.verdict === 'APPROVED';
  return html`<${Card}
    class="review-attempt"
    label=${`Review ${label.toLowerCase()}`}
  >
    <div class="row control-row" data-size="small">
      <h3>${label}</h3>
      <a href=${href(jobPath(round.reviewId))}
        ><${Badge} tone=${approved ? 'ok' : 'warn'}
          >${sentence(round.verdict)}<//
        ></a
      >
      <${RelatedRunAgain} id=${round.reviewId} />
      ${
        round.head &&
        html`<span><${ReviewCommit} sha=${round.head} /></span>
          ${commitRoot && html`<a class="small" href=${commitRoot + round.head}>View commit</a>`}`
      }
      <span class="small muted"
        >${[round.model, round.provider].filter(Boolean).join(' · ')}</span
      >
    </div>
    ${round.ignoredReviewFiles?.length > 0 && html`<p>Ignored ${round.ignoredReviewFiles.length} extra file entries outside the diff.</p>`}
    ${round.reviewFailure && html`<p>${round.reviewFailure}</p>`}
    ${round.recurring?.length > 0 && html`<p>Recurring blockers ${round.recurring.join(', ')}</p>`}
    ${round.rulings?.map((/** @type {any} */ item) => html`<p>${item.id} ${item.status} · ${item.detail}</p>`)}
    <${Findings} rows=${rows.slice(0, FINDINGS_PER_ROUND)} ...${context} />
    ${
      remaining.length > 0 &&
      html`<${MoreFindings} label=${label} rows=${remaining} ...${context} />`
    }
    ${links.map(id => html`<${FollowUp} id=${id} />`)}
    ${round.triage && html`<p><a href=${href(jobPath(round.triage.jobId))}>Independent triage</a></p>`}
  <//>`;
}

/**
 * @param {{pilot:any,commitRoot?:string,job?:any}} props - Persisted reports
 * @returns {Markup} Markup for “Follow-up notes”.
 */
export const ReviewRounds = ({ pilot, commitRoot, job }) => html`
  ${!pilot.history?.length && html`<p>No completed rounds yet.</p>`}
  ${pilot?.extensions?.map((/** @type {any} */ grant) => html`<p>Round ${grant.round} extended automatically to ${grant.limit}. ${grant.reason}</p>`)}
  ${
    pilot?.followUps?.length > 0 &&
    html`<${Disclosure} label="Follow-up notes">
      <pre>${pilot.followUps.join('\n\n')}</pre>
    <//>`
  }
  ${pilot?.approvedSha && html`<p>Approved <${ReviewCommit} sha=${pilot.approvedSha} /></p>`}
  ${
    pilot?.history?.length > 0 &&
    html`<${Timeline}
      label="Review rounds"
      entries=${pilot.history.map(
        (/** @type {any} */ round, /** @type {number} */ i) => ({
          key: round.reviewId,
          at: round.finishedAt ?? 0,
          label: roundLabel(pilot.history, i),
          kind: round.verdict === 'APPROVED' ? 'finished' : 'requeued',
          body: html`<${Attempt}
            round=${round}
            next=${pilot.history.slice(i + 1).find((/** @type {any} */ later) => later.reviewedSha)}
            label=${roundLabel(pilot.history, i)}
            commitRoot=${commitRoot}
            job=${job}
          />`,
        })
      )}
    />`
  }
`;
