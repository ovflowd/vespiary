import { Icon } from '../../components/icons.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import { TruncatedText, workTitle } from '../../components/truncated-text.mjs';
import { StateBadge, Time } from '../../components/ui.mjs';
import { sentenceCase } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { checksOf, queueJob, tryLabel } from '../../lib/queue-titles.mjs';
import { href, jobPath } from '../../lib/router.mjs';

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

/** @param {{state:string}} props - Job state */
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

/** One job shares nothing, so only a success needs no words.
 * @param {any[]} rows - Linked jobs
 * @returns {{state:string,count:number}} State the rows do not repeat */
export function commonState(rows) {
  const { value, count } = shared(
    // On a tie the success stays quiet and the rest stands out.
    rows
      .map(row => row.state)
      .toSorted((a, b) => Number(b === 'succeeded') - Number(a === 'succeeded'))
  );
  return { state: value ?? 'succeeded', count };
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

/** @typedef {{name:string,original?:string,commit?:string,tried?:string}} Name */

/** Rounds and merge queue jobs repeat, so a second one says which try it is.
 * @param {any[]} rows - Linked jobs, oldest first
 * @param {{subject?:string,entry?:any}} context - Title the reader already knows and the merge queue entry
 * @returns {Name[]} Names in the order of the rows */
function namesOf(rows, { subject, entry }) {
  const stored = rows.map(row => ({
    ...row,
    title: row.originalTitle ?? row.title ?? '',
  }));
  const checks = checksOf(stored, entry);
  /** @type {Map<string, number>} */
  const seen = new Map();
  return rows.map((row, i) => {
    const queued = queueJob(stored[i]);
    const title = row.title ? workTitle(row.title) : 'Untitled job';
    if (!queued && !(row.round && title === subject)) {
      return { name: title, original: row.title && stored[i].title };
    }
    const commit = queued?.commit;
    const name = commit
      ? checks(commit)
      : (queued?.name ?? `Round ${row.round}`);
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return { name, commit, tried: tryLabel(count) };
  });
}

/** @param {{row:any,named:Name,common:string,model?:string}} props - Linked job, its name and what the list says already */
const RelationRow = ({ row, named, common, model }) => {
  const { name, original, commit, tried } = named;
  const state = row.state ?? 'unknown';
  const used = modelOf(row);
  const other = used !== model && used;
  const differs = state !== common;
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
        ${differs && html`<${StateBadge} state=${state} />`}
        ${other && html`<span class="muted">${other}</span>`}
      </span>`
    }
    ${row.createdAt && html`<span class="job-relation-time muted"><${Time} at=${row.createdAt} compact /></span>`}
  </li>`;
};

/**
 * One line per job: its state, name and age, and only then what sets it apart.
 *
 * @param {{rows:any[],common:string,model?:string,subject?:string,entry?:any,ordered?:boolean}} props - Linked jobs, the state and model most of them share, the title the reader knows and the merge queue entry
 */
export const RelationList = ({ rows, common, model, ordered, ...context }) => {
  const names = namesOf(rows, context);
  const items = rows.map(
    (row, i) =>
      html`<${RelationRow}
        key=${row.id}
        row=${row}
        named=${names[i]}
        common=${common}
        model=${model}
      />`
  );
  return ordered
    ? html`<ol class="job-relation-list">
        ${items}
      </ol>`
    : html`<ul class="job-relation-list">
        ${items}
      </ul>`;
};
