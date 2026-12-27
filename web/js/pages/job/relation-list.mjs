import { Icon } from '../../components/icons.mjs';
import { namesOf } from '../../components/relation-names.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import { TruncatedText } from '../../components/truncated-text.mjs';
import { StateBadge } from '../../components/ui/state-badge.mjs';
import { Time } from '../../components/ui/time.mjs';
import { sentenceCase } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { queueJob } from '../../lib/queue-titles.mjs';
import { href, jobPath } from '../../lib/router.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @import { Name } from '../../components/relation-names.mjs' */

/** @type {Record<string, [string, string]>} */
const MARKS = {
  succeeded: ['check', 'ok'],
  failed: ['close', 'danger'],
  cancelled: ['circleStop', 'neutral'],
  leased: ['play', 'info'],
  running: ['play', 'info'],
  queued: ['clock', 'neutral'],
  parked: ['pause', 'warn'],
};

/**
 * @param {{state:string}} props - Job state
 * @returns {Markup} A state indicator with its accessible label
 */
const StateMark = ({ state }) => {
  const [icon, tone] = MARKS[state] ?? ['minus', 'neutral'];
  const label = sentenceCase(state);
  return html`<${Tooltip} content=${label} description=${null}
    ><span
      class="job-relation-state"
      data-tone=${tone}
      role="img"
      aria-label=${label}
      ><${Icon} name=${icon} /></span
  ><//>`;
};

/** What most jobs share, so a list says it once at most.
 * @param {any[]} values - One value per job
 * @returns {{value:any,count:number}} Nothing when no two jobs share it */
function shared(values) {
  const [first] = [...Map.groupBy(values, value => value)]
    .map(([value, matches]) => ({ value, count: matches.length }))
    .toSorted((a, b) => b.count - a.count);
  return first?.count > 1 ? first : { value: undefined, count: 0 };
}

/** Git and the project's commands use no model, whatever the job stores. That
 * holds for the merge queue's own jobs only, not for one titled like them.
 * @param {any} row - Linked job
 * @returns {string|undefined} Model that did the work */
const modelOf = row =>
  queueJob({ ...row, title: row.originalTitle ?? row.title })?.agent === false
    ? undefined
    : row.model;

/** @param {any[]} rows - All jobs of a dialog
 * @returns {string|undefined} Model the rows do not repeat */
export function commonModel(rows) {
  const models = rows.map(modelOf).filter(Boolean);
  return new Set(models).size === 1 ? models[0] : shared(models).value;
}

/**
 * @param {{row:any,named:Name,model?:string}} props - Linked job, its name and the model most of the list share
 * @returns {Markup} A related job link with its relationship and model details
 */
const RelationRow = ({ row, named, model }) => {
  const { name, original, commit, tried } = named;
  const state = row.state ?? 'unknown';
  const used = modelOf(row);
  const other = used !== model && used;
  // Only a success needs no words.
  const differs = state !== 'succeeded';
  return html`<li>
    <${StateMark} state=${state} />
    <span class="job-relation-name">
      <${TruncatedText} text=${name} original=${original} multiline
        ><a href=${href(jobPath(row.id))}>${name}</a><//
      >
      ${commit && html`<code>${commit.slice(0, 7)}</code>`}
      ${tried && html`<span class="muted">${tried}</span>`}
    </span>
    ${
      (differs || other) &&
      html`<span class="job-relation-notes">
        ${differs && html`<${StateBadge} state=${state} startedAt=${row.startedAt} />`}
        ${other && html`<span class="muted">${other}</span>`}
      </span>`
    }
    ${row.createdAt && html`<span class="job-relation-time muted"><${Time} at=${row.createdAt} compact /></span>`}
  </li>`;
};

/**
 * One line per job, in order: its state, name and age, and only then what sets
 * it apart.
 *
 * @param {{rows:any[],model?:string}} props - Linked jobs and the model most of them share
 * @returns {Markup} An ordered list of related jobs
 */
export const RelationList = ({ rows, model }) => {
  const names = namesOf(rows);
  return html`<ol class="job-relation-list">
    ${rows.map(
      (row, i) =>
        html`<${RelationRow}
          key=${row.id}
          row=${row}
          named=${names[i]}
          model=${model}
        />`
    )}
  </ol>`;
};
