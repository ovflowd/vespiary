import { useState } from 'preact/hooks';

import { DASH, dateTime, plural, spacedDuration } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import {
  LABELS,
  failedRuns,
  notesOnRuns,
  reasonsOf,
  summaryOf,
  testLine,
  useKnownFailures,
  useProjectChecks,
} from '../lib/project-checks.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { CheckRuns } from './ci.mjs';
import { Disclosure } from './disclosure.mjs';
import { PagingFooter, useWindowedList } from './paging.mjs';
import { TruncatedText } from './truncated-text.mjs';
import { Badge } from './ui/badge.mjs';
import { DataTable } from './ui/data-table.mjs';
import { Empty } from './ui/empty.mjs';
import { ErrorNotice } from './ui/error-notice.mjs';
import { Loaded } from './ui/loaded.mjs';
import { Time } from './ui/time.mjs';

/** @import { Note } from '../lib/project-checks.mjs' */
/** @import { CheckLabel, CheckOverview, ShownRun, ShownTest, StoppedChange } from '../check-types.d.ts' */
/** @import { Markup, Tone } from '../types.d.ts' */

/** @type {Record<ShownRun['result'],{text:string,tone:Tone}>} */
const RESULTS = {
  passed: { text: 'Passed', tone: 'ok' },
  failed: { text: 'Failed', tone: 'danger' },
  flaky: { text: 'Passed on retry', tone: 'warn' },
  unclear: { text: 'No result', tone: 'neutral' },
};

/** Runs of a check before somebody asks for more. */
const RUNS_SHOWN = 8;

/** @param {{labels:CheckLabel[]}} props - What is known about a check or a test
 * @returns {Markup} A small label for each, two at most */
const Labels = ({ labels }) =>
  labels
    .slice(0, 2)
    .map(
      label =>
        html`<${Badge} key=${label} plain tone=${LABELS[label].tone}
          >${LABELS[label].text}<//
        >`
    );

/** What is known about checks that failed. It changes no result.
 * @param {{notes:Note[]}} props - One for each check
 * @returns {Markup} A label and a sentence each, or nothing */
export const CheckNotes = ({ notes }) =>
  notes.map(
    ({ id, labels, text }) =>
      html`<div key=${id} class="check-note small">
        <${Labels} labels=${labels} /><span class="break-anywhere"
          >${text}</span
        >
      </div>`
  );

/** What is known about the checks that failed a job.
 * @param {{job:any}} props - Job with its measurements
 * @returns {Markup} The notes, or nothing */
export const JobCheckNotes = ({ job }) => {
  const failed = failedRuns(job.metadata?.checkRuns);
  const known = useKnownFailures(job.projectId, failed.length ? [job.id] : []);
  return html`<${CheckNotes} notes=${notesOnRuns(known, failed)} />`;
};

/** The checks of a job. What ended it with an error is explained there already.
 * @param {{job:any}} props - Job with its measurements
 * @returns {Markup} An entry for each run, a failed one with what is known */
export const JobCheckRuns = ({ job }) => {
  const runs = job.metadata?.checkRuns;
  const failed = job.error ? [] : failedRuns(runs);
  const known = useKnownFailures(job.projectId, failed.length ? [job.id] : []);
  return html`<${CheckRuns}
    runs=${runs}
    noteOf=${(/** @type {any} */ run) => failed.includes(run) && html`<${CheckNotes} notes=${notesOnRuns(known, [run])} />`}
  />`;
};

/** @param {{run:ShownRun}} props - One run of a check
 * @returns {Markup} Where to read more, or nothing */
const RunLink = ({ run: { at, branch, jobId, url } }) => {
  const about = `on ${branch}, ${dateTime(at)}`;
  if (url) {
    return html` ·
      <a
        href=${url}
        target="_blank"
        rel="noopener noreferrer"
        aria-label=${`GitHub, ${about}`}
        >GitHub</a
      >`;
  }
  return (
    jobId &&
    html` ·
      <a href=${href(jobPath(jobId))} aria-label=${`Job, ${about}`}>Job</a>`
  );
};

/** @param {{runs:ShownRun[]}} props - Newest first
 * @returns {Markup} The last runs as a table */
const Runs = ({ runs }) => {
  const { items, paging } = useWindowedList(runs, '', RUNS_SHOWN);
  const everywhere = runs.every(run => run.satellite);
  return html`<div>
    <h4>Last runs</h4>
    ${everywhere && html`<p class="small muted">A satellite reported all of them.</p>`}
    <${DataTable}
      caption="Last runs"
      columns=${['Result', 'Branch', { label: 'Took', class: 'wide-only' }]}
    >
      ${items.map(
        run =>
          html`<tr key=${`${run.at} ${run.branch} ${run.jobId ?? run.url}`}>
            <td>
              <${Badge} tone=${RESULTS[run.result].tone}
                >${RESULTS[run.result].text}<//
              >${run.satellite && !everywhere && html`<div class="small muted">On a satellite</div>`}
            </td>
            <td class="break-anywhere check-history-branch">
              ${run.branch}
              <div class="small muted">
                <${Time} at=${run.at} /><${RunLink} run=${run} />
              </div>
            </td>
            <td class="wide-only nowrap">
              ${run.durationMs === null ? DASH : spacedDuration(run.durationMs)}
            </td>
          </tr>`
      )}
    <//>
    ${paging && html`<${PagingFooter} table paging=${paging} automatic=${false} moreLabel="Show more" endLabel="All runs shown" />`}
  </div>`;
};

/** @param {{changes:StoppedChange[],total:number,flaky:boolean}} props - Work that failed the check before it landed, and whether that can be chance
 * @returns {Markup} The newest of it */
const Stopped = ({ changes, total, flaky }) =>
  html`<div>
    <h4>Stopped ${plural(total, 'change')}</h4>
    <p class="small muted">
      Work that failed this check before it
      landed.${flaky && ' As the check also fails by chance, some of it may have done nothing wrong.'}
    </p>
    <ul class="known-checks">
      ${changes.map(
        ({ jobId, title, at }) =>
          html`<li key=${jobId}>
            <a class="break-anywhere" href=${href(jobPath(jobId))}>${title}</a>
            <span class="small muted"><${Time} at=${at} /></span>
          </li>`
      )}
    </ul>
  </div>`;

/** @param {{repair:NonNullable<ShownTest['repair']>}} props - Of one test
 * @returns {Markup} What Vespiary does about it */
export const Repair = ({ repair }) => {
  if (repair.state === 'running') {
    return html`<a href=${href(jobPath(repair.jobId))}>Repair job</a>`;
  }
  return repair.state === 'watching'
    ? // The job may also have found nothing to repair.
      html`<span
        >Closed <${Time} at=${repair.at} />, Vespiary watches the next
        runs</span
      >`
    : html`<span>Two repairs did not help</span>`;
};

/** @param {{tests:ShownTest[]}} props - The worst first
 * @returns {Markup} The tests that failed, passed on retry or were slow */
const Tests = ({ tests }) =>
  html`<div>
    <h4>Tests to know about</h4>
    <ul class="known-checks">
      ${tests.map(
        test =>
          html`<li key=${test.id}>
            <span class="break-anywhere"
              >${test.name}
              <${Labels}
                labels=${test.labels}
              />${test.labels.includes('flaky') && test.flakedAt ? html` <span class="small muted">last <${Time} at=${test.flakedAt} /></span>` : ''}</span
            >
            <span class="small muted break-anywhere"
              >${[test.folder, testLine(test)].filter(Boolean).join(' · ')}</span
            >
            ${test.repair && html`<span class="small muted"><${Repair} repair=${test.repair} /></span>`}
          </li>`
      )}
    </ul>
  </div>`;

/** @param {{check:CheckOverview}} props - Check of the project
 * @returns {Markup} What an open row shows */
const Details = ({ check }) => {
  const { labels, runs, changes, stopped, tests } = check;
  return html`<div class="stack">
    ${labels.length > 0 && html`<p>${reasonsOf(check)}</p>`}
    ${tests.length > 0 && html`<${Tests} tests=${tests} />`}
    ${stopped > 0 && html`<${Stopped} changes=${changes} total=${stopped} flaky=${labels.includes('flaky')} />`}
    ${runs.length > 0 && html`<${Runs} runs=${runs} />`}
  </div>`;
};

/** @param {{check:CheckOverview}} props - Check of the project
 * @returns {Markup} Its row, which opens */
const CheckRow = ({ check }) => {
  const { name, labels } = check;
  const [open, setOpen] = useState(false);
  return html`<li>
    <${Disclosure}
      class="check-history-row disclosure-row"
      onToggle=${(/** @type {Event & {currentTarget: HTMLDetailsElement}} */ event) => setOpen(event.currentTarget.open)}
      label=${html`<span class="check-history-name"
          ><${TruncatedText} text=${name} toggleOnClick=${false}
            ><span>${name}</span><//
          ><${Labels} labels=${labels}
        /></span>
        <span class="check-history-line">${summaryOf(check)}</span>`}
    >
      ${open && html`<${Details} check=${check} />`}
    <//>
  </li>`;
};

/** @param {{checks:CheckOverview[]}} props - Those that need a look first
 * @returns {Markup} One row for each, or why there is none */
export const CheckList = ({ checks }) =>
  checks.length
    ? html`<p class="muted">
          Results of the last 90 days. Each commit counts once on a branch.
        </p>
        <ul class="check-history disclosure-list" aria-label="Checks">
          ${checks.map(check => html`<${CheckRow} key=${check.id} check=${check} />`)}
        </ul>`
    : html`<${Empty}
        title="Results appear here once work lands or GitHub runs a workflow"
      />`;

/** How the checks of a project do.
 * @param {{project:{id:string}}} props - Visible project
 * @returns {Markup} The list, live */
export const CheckHistory = ({ project }) => {
  const { data, loading, error, reload } = useProjectChecks(project.id);
  return html`<section class="stack" aria-label="Checks">
    <${ErrorNotice} error=${error} retry=${reload} />
    <${Loaded} loading=${loading} empty=${!data} fallback=${null}>
      <${CheckList} checks=${data ?? []} />
    <//>
  </section>`;
};
