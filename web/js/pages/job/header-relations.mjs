import { useState } from 'preact/hooks';

import { Modal } from '../../components/dialog.mjs';
import { names } from '../../components/relations.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import {
  JobTitle,
  TruncatedText,
  workTitle,
} from '../../components/truncated-text.mjs';
import { StateBadge } from '../../components/ui.mjs';
import { ago } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { href, jobPath } from '../../lib/router.mjs';

/** @type {Record<string,string>} */
const plurals = {
  parent: 'sub-jobs',
  followUpOf: 'follow-ups',
  fixOf: 'fixes',
  reviewOf: 'reviews',
  rerunOf: 'reruns',
  retryOf: 'retries',
  references: 'references',
  dependsOn: 'dependencies',
};

/** @param {any} job - Current job */
function parentChain(job) {
  const stack = new Map(
    /** @type {any[]} */ (job.stack ?? []).map(row => [row.id, row])
  );
  const ancestors = [];
  const seen = new Set([job.id]);
  const current = stack.get(job.id);
  let next = current?.relatedId;
  while (next && stack.has(next) && !seen.has(next)) {
    seen.add(next);
    const ancestor = stack.get(next);
    ancestors.push(ancestor);
    next = ancestor.relatedId;
  }
  return ancestors;
}

/** @param {any} row - Relation edge and linked job */
function relationKind(row) {
  return row.type === 'references' && row.kind === 'review'
    ? 'reviewOf'
    : row.type;
}

/** Whether this job reviews the linked one, whose state is not the review's.
 * @param {any} row - Relation edge and linked job
 * @param {boolean} sent - Whether the current job points to this relation */
const reviewsWork = (row, sent) => sent && row.type === 'reviewOf';

/** @param {any} job - Current job
 * @param {any} first - Representative relation
 * @param {boolean} sent - Whether the current job points to this relation
 * @param {number} count - Jobs in the group */
function groupLabel(job, first, sent, count) {
  const kind = relationKind(first);
  if (reviewsWork(first, sent)) {
    const round = job.metadata?.reviewRound;
    return `Reviews this work${round ? `, round ${round}` : ''}`;
  }
  let label = names[kind] ?? 'Relation';
  if (!sent && kind === 'fixOf') {
    label = 'Fixed by';
  } else if (!sent && kind === 'references') {
    label = 'Referenced by';
  }
  if (count > 1) {
    label = `${count} ${plurals[kind] ?? 'relations'}`;
  } else if (kind === 'reviewOf' && first.round) {
    label = `Reviewed in round ${first.round}`;
  }
  return label;
}

/** @param {any} job - Current job
 * @param {any} parent - Direct parent displayed in the header */
function relationGroups(job, parent) {
  const current = job.stack?.find(
    (/** @type {any} */ row) => row.id === job.id
  );
  /** @type {any[]} */
  const outgoing = (job.relations ?? []).filter(
    (/** @type {any} */ row) =>
      row.id !== parent?.id ||
      row.type !== current?.type ||
      row.type === 'reviewOf'
  );
  /** @type {any[]} */
  const incoming = job.relatedJobs ?? [];
  const outgoingRows = new Set(outgoing);
  const groups = Map.groupBy([...outgoing, ...incoming], row => {
    const sent = outgoingRows.has(row);
    const target = sent ? row.id : job.id;
    const review = row.type === 'references' && row.kind === 'review';
    return JSON.stringify([
      relationKind(row),
      (review && row.reviewTarget) || target,
      sent,
    ]);
  });
  return [...groups.values()].map(rows => {
    const first = rows[0];
    const sent = outgoingRows.has(first);
    const target =
      sent || (first.type === 'references' && first.kind === 'review')
        ? first
        : job;
    const label = groupLabel(job, first, sent, rows.length);
    const states = [...Map.groupBy(rows, row => row.state)]
      .filter(([state]) => state)
      .map(([state, matches]) => `${matches.length} ${state}`)
      .join(', ');
    const title = workTitle(
      target.title ?? target.id,
      target.autopilot?.rootTitle
    );
    return {
      rows,
      sent,
      title,
      label: [
        label,
        title !== workTitle(job.title, job.autopilot?.rootTitle) && title,
        !reviewsWork(first, sent) && states,
      ]
        .filter(Boolean)
        .join(' · '),
    };
  });
}

/** @param {{job:any}} props - Current job */
export function HeaderRelations({ job }) {
  const [panel, setPanel] = useState('');
  const ancestors = parentChain(job);
  const [parent] = ancestors;
  const root = ancestors.at(-1);
  const middle = ancestors.slice(1, -1);
  const summaries = relationGroups(job, parent);
  if (!parent && !summaries.length) {
    return null;
  }
  const count = summaries.reduce(
    (total, group) => total + group.rows.length,
    0
  );
  const summary =
    summaries.length === 1 ? summaries[0].label : `${count} relations`;
  return html`<div
    class="job-header-context control-row small"
    data-size="small"
  >
    ${parent && html`<span>Parent</span><${JobTitle} job=${parent} href=${href(jobPath(parent.id))} />`}
    ${root && root !== parent && html`<span>Root</span><${JobTitle} job=${root} href=${href(jobPath(root.id))} />`}
    ${middle.length > 0 && html`<button type="button" aria-haspopup="dialog" aria-expanded=${panel === 'ancestors'} onClick=${() => setPanel('ancestors')}>${middle.length} more ${middle.length === 1 ? 'ancestor' : 'ancestors'}</button>`}
    ${
      summaries.length > 0 &&
      html`<${TruncatedText} text=${summary} composite
        ><button
          type="button"
          class="job-relations-trigger"
          aria-haspopup="dialog"
          aria-expanded=${panel === 'relations'}
          onClick=${() => setPanel('relations')}
        >
          <span class="truncate">${summary}</span>
        </button><//
      >`
    }
    <${Modal}
      open=${Boolean(panel)}
      title=${panel === 'ancestors' ? 'Parent chain' : 'Job relations'}
      onClose=${() => setPanel('')}
    >
      ${
        panel === 'ancestors'
          ? html`<ol class="job-relation-list">
              ${middle.map(row => html`<li key=${row.id}><${JobTitle} job=${row} href=${href(jobPath(row.id))} /><${StateBadge} state=${row.state} /></li>`)}
            </ol>`
          : panel === 'relations' &&
            html`<div class="job-relation-groups">
              <${RelationGroups} job=${job} groups=${summaries} />
            </div>`
      }
    <//>
  </div>`;
}

/** @param {{job:any, groups:ReturnType<typeof relationGroups>}} props - Grouped relation rows */
function RelationGroups({ job, groups }) {
  return groups.map(
    ({ rows, sent, title, label }) =>
      html`<section>
        <h3>${label}</h3>
        <ul class="job-relation-list">
          ${rows.map(row => {
            const round = !reviewsWork(row, sent) && row.round;
            const name = workTitle(row.title ?? row.id);
            const known =
              row.title &&
              (name === title ||
                name === workTitle(job.title, job.autopilot?.rootTitle));
            return html`<li key=${row.id}>
              ${
                known
                  ? html`<${Tooltip}
                      content=${row.originalTitle ?? row.title}
                      toggleOnClick=${false}
                      ><a href=${href(jobPath(row.id))}
                        >${round ? `Round ${round}` : `#${row.id.slice(-8)}`}</a
                      ><//
                    >`
                  : html`<${JobTitle}
                      job=${row}
                      href=${href(jobPath(row.id))}
                    />`
              }
              <${StateBadge} state=${row.state} />
              <span class="small muted"
                >${[row.model, row.createdAt && ago(row.createdAt)].filter(Boolean).join(' · ')}</span
              >
            </li>`;
          })}
        </ul>
      </section>`
  );
}
