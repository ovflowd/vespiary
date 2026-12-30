import { api } from '../lib/api.mjs';
import { dateTime } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { deniedReason, may } from '../lib/rights.mjs';
import { href, jobPath, navigate } from '../lib/router.mjs';
import { toast } from '../lib/toast.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { CopyButton } from './buttons/copy-button.mjs';
import { ChipsField } from './chips-field.mjs';
import { countWords } from './count-label.mjs';
import { CheckField } from './fields/check-field.mjs';
import { Entry } from './key-values.mjs';
import { Notice } from './notice.mjs';
import { Tooltip } from './tooltip.mjs';
import { Badge } from './ui/badge.mjs';
import { ErrorNotice } from './ui/error-notice.mjs';
import { Time } from './ui/time.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { Tone } from '../types.d.ts' */
/** @import { DraftForm } from './draft-status.mjs' */

/** @typedef {{state:string,url?:string,failures?:string[]}} Chip */
/** @typedef {{project:string,name:string,sha?:string,url?:string,steps?:string[]}} Target */
/** @typedef {Target & {branch:string,detail:string,reason?:string}} RedBranch */
/** @typedef {{observe:boolean,workflows:string[],notify:boolean}} Settings */
/** @type {Record<string,Tone>} */
const tones = {
  passing: 'ok',
  queued: 'info',
  running: 'info',
  failing: 'danger',
  cancelled: 'warn',
  none: 'neutral',
  unknown: 'neutral',
};

/** @param {string} state - Observed CI state
 * @returns {string} Badge label */
const ciLabel = state => (state === 'none' ? 'No CI checks' : `CI ${state}`);

/**
 * @param {{ci?:Chip}} props - Observed commit
 * @returns {Markup} Markup for the tooltip, or no content when hidden.
 */
export function CiChip({ ci }) {
  if (!ci) {
    return null;
  }
  const badge = html`<${Badge} tone=${tones[ci.state]}
    >${ciLabel(ci.state)}<//
  >`;
  if (!ci.url) {
    return badge;
  }
  const detail = ci.failures?.length
    ? `Failed: ${ci.failures.join(', ')}`
    : 'Open run';
  return html`<${Tooltip} content=${detail}
    ><a href=${ci.url} target="_blank" rel="noopener noreferrer">${badge}</a><//
  >`;
}

/** Why the badge says what it says, and how old that is.
 * @param {any} ci - Observation of the default branch
 * @returns {string} One or more sentences */
function ciReason({ current, last, problem, observedAt }) {
  if (!current) {
    const before =
      last &&
      `Last result: ${last.sha.slice(0, 7)} was ${last.state}${last.at ? ` on ${dateTime(last.at)}` : ''}.`;
    return [problem ?? 'Not read yet.', before].filter(Boolean).join(' ');
  }
  const failed =
    current.failures?.length > 0 && `Failed: ${current.failures.join(', ')}.`;
  return [
    current.gap?.text,
    failed,
    `${current.sha.slice(0, 7)}${observedAt ? `, read ${dateTime(observedAt)}` : ''}.`,
  ]
    .filter(Boolean)
    .join(' ');
}

/** The state of the default branch in a table cell. It opens the runs.
 * @param {{project:any,onOpen:()=>void}} props - Visible project and what a click does
 * @returns {Markup} Markup for the tooltip, or no content when hidden.
 */
export function BranchCi({ project, onOpen }) {
  const { ci, name } = project;
  if (!ci?.settings.observe) {
    return null;
  }
  const state = ci.current?.state ?? 'unknown';
  return html`<${Tooltip} content=${ciReason(ci)} toggleOnClick=${false}
    ><button
      type="button"
      class=${`badge ${tones[state]}`}
      aria-label=${`${ciLabel(state)}, show the runs of ${name}`}
      onClick=${onOpen}
    >
      ${ciLabel(state)}
    </button><//
  >`;
}

/** The number of known problems in a table cell. It opens the list.
 * @param {{project:any,onOpen:()=>void}} props - Visible project and what a click does
 * @returns {Markup} Markup for the badge, or no content when hidden.
 */
export function KnownProblems({ project, onOpen }) {
  const { knownChecks: count, name } = project;
  if (!count) {
    return null;
  }
  const text = `${count} known ${countWords(count, 'problem')}`;
  return html`<button
    type="button"
    class="badge warn plain"
    aria-label=${`${text}, show the list of ${name}`}
    onClick=${onOpen}
  >
    ${text}
  </button>`;
}

/**
 * @param {{target?:Target}} props - Failed run, with its commit if a job can fix it
 * @returns {Markup} Markup for the action button, or no content when hidden.
 */
export function CiActions({ target }) {
  if (!target) {
    return null;
  }
  const { project, sha } = target;
  /** Queue only after an explicit click. */
  async function create() {
    const job = await api.post(
      `/projects/${encodeURIComponent(project)}/ci/fix`,
      { sha }
    );
    navigate(jobPath(job.id));
  }
  return html`${target.url && html`<a href=${target.url} target="_blank" rel="noopener noreferrer">Open run</a>`}
    ${sha && !deniedReason('queue', { id: target.project, name: target.name }) && html`<${ActionButton} class="small" onClick=${create}>Create fix job<//>`}
    <${LeaveSteps} target=${target} />`;
}

/** Ends repairs and messages for red steps, also those that can never pass.
 * @param {{target:Target}} props - Red steps
 * @returns {Markup} The button, or no content for who may not */
export function LeaveSteps({ target }) {
  const { project, steps } = target;
  /** Only after an explicit click. */
  async function leave() {
    await api.post(`/projects/${encodeURIComponent(project)}/ci/leave`, {
      steps,
    });
    toast('Vespiary leaves it alone until it passes.', 'ok');
  }
  return mayLeave(target)
    ? html`<${ActionButton} class="small" onClick=${leave}>Leave it<//>`
    : null;
}

/** @param {Target} target - Red steps
 * @returns {boolean} Whether there is something this person may leave alone */
const mayLeave = ({ project, name, steps }) =>
  Boolean(steps?.length) && may('steer', { id: project, name });

/** What is red on a branch, and what Vespiary does about it.
 * @param {{red:RedBranch}} props - Red steps of one branch
 * @returns {Markup} The notice */
export const RedBranchNotice = ({ red }) => {
  const { project, name, branch, detail, reason } = red;
  const page = `/projects?ci=${encodeURIComponent(project)}`;
  const text = [detail, reason].filter(Boolean).join(' · ');
  return html`<${Notice}
    tone="danger"
    role="status"
    title=${`CI red on ${branch}`}
  >
    <p><a href=${href(page)}>${name}</a> · ${text}</p>
    ${mayLeave(red) && html`<div class="row control-row" data-size="small"><${LeaveSteps} target=${red} /></div>`}
  <//>`;
};

/**
 * @param {{project:string,jobId?:string}} props - Project or published job
 * @returns {Markup} Markup for the action button, or no content when hidden.
 */
export function RefreshCi({ project, jobId }) {
  /** Ask the daemon for a new observation. */
  async function refresh() {
    await api.post(`/projects/${encodeURIComponent(project)}/ci/refresh`, {
      jobId,
    });
    toast('CI refresh scheduled.', 'ok');
  }
  return may('steer', { id: project, name: project })
    ? html`<${ActionButton} class="small" onClick=${refresh}>Refresh CI<//>`
    : null;
}

/**
 * @param {{value:Settings,form?:DraftForm,onChange:(settings:Settings)=>void}} props - Project overrides
 * @returns {Markup} Markup for “Observe CI”, or no content when hidden.
 */
export function CiSettings({ value, form, onChange }) {
  return html`<fieldset class="stack">
    <legend>Continuous integration</legend>
    <${CheckField}
      label="Observe CI"
      checked=${value.observe}
      onChange=${(/** @type {boolean} */ observe) => onChange({ ...value, observe })}
    />
    <${ChipsField}
      label="Workflows to watch"
      draftEntry=${form ? { form, path: 'preferences.ci.workflows' } : null}
      values=${value.workflows}
      hint="Leave empty for all checks and workflows. Use exact workflow names."
      onChange=${(/** @type {string[]} */ workflows) => onChange({ ...value, workflows })}
    />
    <${CheckField}
      label="Notify when main is red"
      checked=${value.notify}
      onChange=${(/** @type {boolean} */ notify) => onChange({ ...value, notify })}
    />
  </fieldset>`;
}

/**
 * @param {{ci:any}} props - What GitHub did not give
 * @returns {Markup} Markup for the read problem, or no content when hidden.
 */
const ReadProblem = ({ ci: { problem, current } }) => {
  const text = problem ?? current?.gap?.text;
  return text ? html`<p role="status">${text}</p>` : null;
};

/**
 * @param {{project:any}} props - Visible GitHub project
 * @returns {Markup} Markup for “Continuous integration”.
 */
export function ProjectCi({ project }) {
  const { id, name, ci } = project;
  const { branch, current, last, history, problem, settings } = ci;
  if (!settings.observe) {
    return html`<p>CI observation is off.</p>`;
  }
  const empty = problem
    ? html`<${CiChip} ci=${{ state: 'unknown' }} />`
    : 'No result yet';
  return html`<section class="stack" aria-label="Continuous integration">
    <div class="row control-row" data-size="small">
      <strong>${branch ?? project.defaultBranch ?? 'Default branch'}</strong>
      ${current ? html`<code>${current.sha.slice(0, 12)}</code><${CiChip} ci=${current} />` : empty}
      <${RefreshCi} project=${id} />
      ${current?.state === 'failing' && html`<${CiActions} target=${{ project: id, name, sha: current.sha, url: current.url }} />`}
    </div>
    ${last && html`<p>Out of date · <code>${last.sha.slice(0, 12)}</code> was ${last.state} <${Time} at=${last.at} /></p>`}
    <${ReadProblem} ci=${ci} />
    ${current?.failures?.length > 0 && html`<p>Failed jobs and checks · ${current.failures.join(', ')}</p>`}
    <h3>Last 10 runs</h3>
    ${
      history?.length
        ? history.map(
            (/** @type {any} */ run) =>
              html`<div class="row">
                <${CiChip}
                  ci=${{ ...run, failures: run.failures.map((/** @type {any} */ j) => j.name) }}
                />
                <strong>${run.name}</strong>
                <code>${run.sha.slice(0, 12)}</code>
                ${(run.end ?? run.start) && html`<${Time} at=${run.end ?? run.start} />`}
              </div>`
          )
        : html`<p class="muted">No runs observed yet.</p>`
    }
  </section>`;
}

/** Failed checks reviewers saw that no reviewed change caused.
 * @param {{project:{name:string}}} props - Visible project
 * @returns {Markup} Markup for “Known problems”.
 */
export function KnownChecks({ project }) {
  const params = new URLSearchParams({
    grouped: 'page',
    for: 'checks',
    project: project.name,
    limit: '50',
  });
  const { data, error } = useResource(
    signal => api.get(`/followups?${params}`, { signal }),
    [String(params)],
    { events: ['job.updated'] }
  );
  const items = /** @type {any[]} */ (data?.items ?? []);
  return html`<section class="stack" aria-label="Known problems">
    <p class="muted">Checks that already failed on the target.</p>
    <${ErrorNotice} error=${error} />
    ${data && !items.length && html`<p class="muted">None right now.</p>`}
    <ul class="known-checks">
      ${items.map(
        item =>
          html`<li key=${item.id}>
            <a
              class="break-anywhere"
              href=${href(`/followups/${encodeURIComponent(item.id)}`)}
              ><code
                >${item.finding.location.file}#${item.finding.location.symbol}</code
              ></a
            >
            <span class="small muted"
              >Reported
              ${item.reports === 1 ? 'once' : `${item.reports} times`}, last
              <${Time} at=${item.seenAt} />
              ${item.createdAt && html` · first <${Time} at=${item.createdAt} />`}</span
            >
          </li>`
      )}
    </ul>
  </section>`;
}

/**
 * @param {{ sha:string, base?:string, url?:string, label:string }} props - Commit, rebase context and optional history link
 * @returns {Markup} The abbreviated commit with a full-value tooltip and copy control
 */
export function CommitHash({ sha, base, url, label }) {
  const short = html`<code>${sha.slice(0, 7)}</code>`;
  return html`<span class="commit-hash">
    <${Tooltip}
      content=${sha + (base ? ` · rebased onto ${base.slice(0, 7)} (${base})` : '')}
      focusable
      toggleOnClick=${!url}
    >
      ${url ? html`<a href=${url}>${short}</a>` : html`<code tabindex="0">${sha.slice(0, 7)}</code>`}
    <//>
    <${CopyButton} compact text=${sha} label=${label} />
  </span>`;
}

/** Measurements kept with the job, including each retry.
 * @param {{runs:unknown,noteOf?:(run:any)=>Markup}} props - Command outcomes, and what is known about one
 * @returns {Markup} Check entries */
export function CheckRuns({ runs, noteOf }) {
  return html`${
    Array.isArray(runs) &&
    runs.map(
      (/** @type {any} */ run) =>
        run &&
        typeof run.command === 'string' &&
        html`<${Entry}
          term=${run.state === 'target' ? 'Target check' : 'Check'}
        >
          <code class="break-anywhere">${run.command}</code>
          <div>${`${run.durationMs} ms · ${run.reason} ${run.code ?? ''}`}</div>
          ${run.state === 'flaky' && html`<${Badge} tone="warn" plain>flaky<//>`}
          ${run.state === 'inherited' && html`<${Badge} tone="warn">known failure<//>`}
          ${typeof run.decision === 'string' && html`<div class="break-anywhere">${String(run.decision)}</div>`}
          ${noteOf?.(run)}
        <//>`
    )
  }`;
}
