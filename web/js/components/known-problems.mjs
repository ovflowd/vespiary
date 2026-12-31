import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { ago, dateTime, plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import {
  problemFiles,
  problemOf,
  SEEN,
  SORTS,
} from '../lib/known-problems.mjs';
import { href } from '../lib/router.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { Disclosure } from './disclosure.mjs';
import { SearchField } from './fields/search-field.mjs';
import { SelectField } from './fields/select-field.mjs';
import { FilteredEmpty } from './filtered-empty.mjs';
import { FilterBar } from './list-controls.mjs';
import { PagingFooter, useWindowedList } from './paging.mjs';
import { Tooltip } from './tooltip.mjs';
import { TruncatedText } from './truncated-text.mjs';
import { ErrorNotice } from './ui/error-notice.mjs';
import { Loaded } from './ui/loaded.mjs';
import { Time } from './ui/time.mjs';

/** @import { Problem, ProblemFile } from '../lib/known-problems.mjs' */
/** @import { Markup } from '../types.d.ts' */

/** Files, and problems of an open file, before somebody asks for more. */
const FILES_SHOWN = 15;
const PROBLEMS_SHOWN = 8;
/** The most the server answers at once. */
const READ = 200;
const NO_FILTERS = { search: '', seen: '' };

/** All of them, as files are grouped, searched and ordered here.
 * @param {string} project - Its name
 * @param {AbortSignal} signal - Lifetime of the dialog
 * @returns {Promise<Problem[]>} The open known problems */
async function readProblems(project, signal) {
  /** @type {any[]} */
  const items = [];
  let total = 1;
  for (let offset = 0; offset < total; offset += READ) {
    const params = new URLSearchParams({
      grouped: 'page',
      for: 'checks',
      project,
      limit: String(READ),
      offset: String(offset),
    });
    const page = await api.get(`/followups?${params}`, { signal });
    items.push(...page.items);
    total = page.total ?? 0;
  }
  return Array.from(new Map(items.map(i => [i.id, i])).values(), problemOf);
}

/** @param {{problem:Problem}} props - One known problem
 * @returns {Markup} Its link, how often and when last, in one line */
const ProblemLine = ({ problem }) => {
  const { id, file, symbol, name, reports, seenAt, createdAt } = problem;
  const full = symbol ? `${file}#${symbol}` : file;
  return html`<span class="known-problem">
    <${Tooltip}
      content=${createdAt ? `${full} · first reported ${dateTime(createdAt)}` : full}
      toggleOnClick=${false}
      ><a class="truncate" href=${href(`/followups/${encodeURIComponent(id)}`)}
        >${name}</a
      ><//
    >
    <span class="small muted nowrap"
      >${reports === 1 ? 'once' : `${reports} times`}</span
    >
    <span class="small muted nowrap"><${Time} at=${seenAt} compact /></span>
  </span>`;
};

/** @param {{problems:Problem[]}} props - Those of one file
 * @returns {Markup} A line each, the first few */
const Problems = ({ problems }) => {
  const { items, paging } = useWindowedList(problems, '', PROBLEMS_SHOWN);
  return html`<ul class="known-problems">
      ${items.map(p => html`<li key=${p.id}><${ProblemLine} problem=${p} /></li>`)}
    </ul>
    ${paging && html`<${PagingFooter} table paging=${paging} automatic=${false} moreLabel="Show more" endLabel="All shown" />`}`;
};

/** @param {{group:ProblemFile}} props - A file
 * @returns {Markup} Its name, then its folder as far as there is room */
const FileName = ({ group: { name, folder } }) =>
  html`<span class="check-history-name known-file"
    ><strong class="break-anywhere">${name}</strong>${
      folder &&
      html`<${TruncatedText} text=${folder} toggleOnClick=${false}
        ><span class="small muted">${folder}</span><//
      >`
    }</span
  >`;

/** A file with one problem shows it at once. One with more opens.
 * @param {{group:ProblemFile,searching:boolean}} props - The file, and whether to show what matched
 * @returns {Markup} Its row */
const FileRow = ({ group, searching }) => {
  const { problems, reports, seenAt } = group;
  const [open, setOpen] = useState(searching);
  if (problems.length === 1) {
    return html`<li>
      <${FileName} group=${group} />
      <${ProblemLine} problem=${problems[0]} />
    </li>`;
  }
  return html`<li>
    <${Disclosure}
      class="check-history-row disclosure-row"
      open=${searching}
      onToggle=${(/** @type {Event & {currentTarget: HTMLDetailsElement}} */ event) => setOpen(event.currentTarget.open)}
      label=${html`<${FileName} group=${group} />
        <span class="check-history-line small muted"
          >${problems.length} problems · ${reports} reports ·
          ${ago(seenAt, true)}</span
        >`}
    >
      ${open && html`<${Problems} problems=${problems} />`}
    <//>
  </li>`;
};

/** @param {Record<string,string>} choices - Values and their names
 * @returns {{value:string,label:string}[]} For a select */
const options = choices =>
  Object.entries(choices).map(([value, label]) => ({ value, label }));

/** @param {{view:{search:string,seen:string,sort:string},change:(next:object)=>void,files:ProblemFile[]}} props - The filters, their setter and what they match
 * @returns {Markup} Search, filter and order */
const Toolbar = ({ view, change, files }) => {
  const count = files.reduce((sum, f) => sum + f.problems.length, 0);
  return html`<${FilterBar}
    label="Filter known problems"
    active=${view.seen ? 1 : 0}
    summary=${html`<span class="page-count" aria-live="polite">${plural(count, 'problem')} in ${plural(files.length, 'file')}</span>`}
  >
    <${SearchField}
      label="Search"
      placeholder="File or name"
      value=${view.search}
      onChange=${(/** @type {string} */ search) => change({ search })}
    />
    <${SelectField}
      label="Last seen"
      value=${view.seen}
      options=${options(SEEN)}
      onChange=${(/** @type {string} */ seen) => change({ seen })}
    />
    <${SelectField}
      label="Sort"
      value=${view.sort}
      options=${options(SORTS)}
      onChange=${(/** @type {string} */ sort) => change({ sort })}
    />
  <//>`;
};

/** @param {{problems:Problem[]}} props - At least one
 * @returns {Markup} The files that match, a page of them */
const ProblemList = ({ problems }) => {
  const [view, setView] = useState({ ...NO_FILTERS, sort: 'newest' });
  /** @param {object} next - Changed filters
   * @returns {void} */
  const change = next => setView(old => ({ ...old, ...next }));
  const files = problemFiles(problems, { ...view, now: Date.now() });
  const { search, seen, sort } = view;
  const { items, paging } = useWindowedList(
    files,
    JSON.stringify([search, seen, sort]),
    FILES_SHOWN
  );
  return html`<${Toolbar} view=${view} change=${change} files=${files} /> ${
      files.length
        ? html`<ul
            class="check-history disclosure-list known-files"
            aria-label="Files"
          >
            ${items.map(group => html`<${FileRow} key=${group.file} group=${group} searching=${Boolean(search.trim())} />`)}
          </ul>`
        : html`<${FilteredEmpty}
            title="No matching problems"
            onReset=${() => change(NO_FILTERS)}
          />`
    }
    ${paging && html`<${PagingFooter} table paging=${paging} automatic=${false} moreLabel="Show more files" endLabel="All files shown" />`}`;
};

/** Failed checks reviewers saw that no reviewed change caused.
 * @param {{project:{name:string}}} props - Visible project
 * @returns {Markup} Markup for “Known problems”.
 */
export function KnownChecks({ project }) {
  const { data, error, loading } = useResource(
    signal => readProblems(project.name, signal),
    [project.name],
    { events: ['job.updated'] }
  );
  return html`<section class="stack known-list" aria-label="Known problems">
    <p class="muted">Checks that already failed on the target.</p>
    <${ErrorNotice} error=${error} />
    <${Loaded}
      loading=${loading}
      empty=${!data?.length}
      fallback=${data && html`<p class="muted">None right now.</p>`}
    >
      <${ProblemList} problems=${data} />
    <//>
  </section>`;
}
