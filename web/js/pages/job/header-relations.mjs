import { useState } from 'preact/hooks';

import { Modal } from '../../components/dialog.mjs';
import { names } from '../../components/relations.mjs';
import {
  JobTitle,
  TruncatedText,
  workTitle,
} from '../../components/truncated-text.mjs';
import { html } from '../../lib/html.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { commonModel, commonState, RelationList } from './relation-list.mjs';

/** @type {Record<string,string>} */
const plurals = {
  parent: 'sub-jobs',
  followUpOf: 'follow-ups',
  fixOf: 'fixes',
  reviewOf: 'reviews',
  rerunOf: 'reruns',
  retryOf: 'retries',
};

/** @type {Record<string,string>} */
const pointsTo = {
  parent: 'Part of',
  followUpOf: 'Follow-up to',
  fixOf: 'Fixes',
  rerunOf: 'Runs again',
  retryOf: 'Retries',
  references: 'Refers to',
  dependsOn: 'Depends on',
};

/** @type {Record<string,string>} */
const pointedAt = { references: 'Referenced by', dependsOn: 'Needed by' };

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
  const label = (sent ? pointsTo : pointedAt)[kind];
  if (label || (sent && kind !== 'reviewOf')) {
    return [label ?? 'Related to', count > 1 && `${count} jobs`]
      .filter(Boolean)
      .join(' ');
  }
  if (count > 1) {
    return `${count} ${plurals[kind] ?? 'relations'}`;
  }
  return kind === 'fixOf' ? 'Fixed by' : (names[kind] ?? 'Relation');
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
    const review = row.type === 'references' && row.kind === 'review';
    return JSON.stringify([
      relationKind(row),
      review && row.reviewTarget,
      outgoingRows.has(row),
    ]);
  });
  const own = workTitle(job.title ?? '', job.autopilot?.rootTitle);
  return [...groups.values()].map(rows => {
    const [first] = rows;
    const sent = outgoingRows.has(first);
    return {
      rows,
      label: groupLabel(job, first, sent, rows.length),
      // Reviews carry the title of the work, which can be another job's.
      subject:
        first.type === 'references' && first.kind === 'review'
          ? workTitle(first.title ?? '')
          : own,
      own,
      sent,
      quiet: reviewsWork(first, sent),
    };
  });
}

/** @typedef {ReturnType<typeof relationGroups>[number]} Group */

/** @param {Group} group - Jobs with the same relation
 * @returns {string} What the closed list says about them */
function summaryOf({ rows, label, subject, own, sent, quiet }) {
  const [first] = rows;
  const only = rows.length === 1;
  const states = [...Map.groupBy(rows, row => row.state)]
    .filter(([state]) => state)
    .map(([state, { length }]) =>
      only ? state : `${length === rows.length ? 'all' : length} ${state}`
    );
  const title =
    only && sent && !quiet && subject === own && workTitle(first.title ?? '');
  return [
    title ? `${label} ${title}` : label,
    subject !== own && subject,
    !quiet && states.join(', '),
  ]
    .filter(Boolean)
    .join(' · ');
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
    summaries.length === 1 ? summaryOf(summaries[0]) : `${count} relations`;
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
      class="job-relations"
      onClose=${() => setPanel('')}
    >
      ${
        panel === 'ancestors'
          ? html`<${RelationList}
              ordered
              rows=${middle}
              common="succeeded"
              model=${commonModel(middle)}
            />`
          : html`<${RelationGroups} job=${job} groups=${summaries} />`
      }
    <//>
  </div>`;
}

/** @param {Group} group - Jobs with the same relation
 * @param {{state:string,count:number}} common - State most of them share
 * @returns {string} What the rows below do not say */
function headingOf({ rows, label, subject, own }, { state, count }) {
  const rounds = rows.some(row => row.round);
  const shared = count === rows.length ? `all ${state}` : `${count} ${state}`;
  return [label, rounds && subject !== own && subject, count > 0 && shared]
    .filter(Boolean)
    .join(' · ');
}

/** @param {{job:any, groups:Group[]}} props - Grouped relations */
function RelationGroups({ job, groups }) {
  const model = commonModel(groups.flatMap(group => group.rows));
  const { merge, bases = [] } = job;
  const entry = {
    base: merge?.base,
    target: merge?.target ?? (bases.length === 1 ? bases[0] : undefined),
  };
  return groups.map(group => {
    const { rows, subject } = group;
    const common = commonState(rows);
    return html`<section>
      <h3>${headingOf(group, common)}</h3>
      <${RelationList}
        rows=${rows}
        common=${common.state}
        model=${model}
        subject=${subject}
        entry=${entry}
      />
    </section>`;
  });
}
