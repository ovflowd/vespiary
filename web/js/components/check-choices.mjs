import { api } from '../lib/api.mjs';
import { plural, shortDay } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { useSubmit } from '../lib/use-submit.mjs';
import { Disclosure } from './disclosure.mjs';
import { CheckField } from './fields/check-field.mjs';
import { SelectField } from './fields/select-field.mjs';
import { Notice } from './notice.mjs';
import { PagingFooter, useWindowedList } from './paging.mjs';
import { ErrorNotice } from './ui/error-notice.mjs';
import { FormError } from './ui/form-error.mjs';
import { Loaded } from './ui/loaded.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { CheckChoices as Choices, CheckRunsWhen } from '../check-types.d.ts' */

/** @typedef {{mode?:Choices['mode'],runs?:Record<string,CheckRunsWhen>,alone?:Record<string,boolean>}} Change */

/** Checks shown before somebody asks for more. */
const STEPS_SHOWN = 10;

const LEVELS = [
  { value: 'everything', label: 'Check everything' },
  { value: 'needed', label: 'Leave out what a change does not need' },
];

const WHEN = [
  { value: 'always', label: 'Before every landing' },
  { value: 'when-it-matters', label: 'When a change needs it' },
  { value: 'after-landing', label: 'After landing' },
];

/** @param {{asked:NonNullable<Choices['suggested']>,disabled:boolean,onAnswer:(check:string,leaveOut:boolean)=>void}} props - Checks that the trials never needed
 * @returns {Markup} One question for each */
const Questions = ({ asked, disabled, onAnswer }) =>
  html`${asked.map(
    ({ id, name, minutes, held }) =>
      html`<div
        key=${id}
        class="notice stack break-anywhere"
        role="group"
        aria-label=${name}
      >
        <p>
          ${name} takes about ${minutes} min. In ${held} of ${held} changes
          where the reviewer would have skipped it, it passed. Work that lands
          without you still runs it. Saying yes starts the checks of waiting
          work over and ends a standing approval.
        </p>
        <div class="row control-row" data-size="small">
          <button
            class="small"
            disabled=${disabled}
            onClick=${() => onAnswer(id, true)}
          >
            Skip it when it cannot matter
          </button>
          <button
            class="small"
            disabled=${disabled}
            onClick=${() => onAnswer(id, false)}
          >
            Keep running it
          </button>
        </div>
      </div>`
  )}`;

/** @param {Choices} choices - Of a project
 * @returns {string} What happens to its checks, in one sentence */
function sentence({ mode, chosen, unreadable, steps }) {
  if (unreadable) {
    return 'The saved list of checks cannot be read, so every check runs.';
  }
  if (mode === 'needed') {
    /** @type {(run:CheckRunsWhen,says:(them:string)=>string)=>string|false} */
    const some = (run, says) => {
      const count = steps.filter(step => step.run === run).length;
      return (
        count > 0 &&
        `${count} of ${plural(steps.length, 'check')} ${says(count === 1 ? 'it' : 'them')}`
      );
    };
    return [
      some(
        'when-it-matters',
        them =>
          `can be left out when the reviewer judges that a change cannot make ${them} fail.`
      ),
      some(
        'after-landing',
        them =>
          `can wait until after landing. Nobody judges first whether the change can make ${them} fail.`
      ),
      'What is left out runs after the change landed.',
    ]
      .filter(Boolean)
      .join(' ');
  }
  return chosen
    ? 'Every check runs before work lands.'
    : 'Every check runs before work lands, as before. Nobody has chosen otherwise for this project.';
}

/** @param {Choices} choices - Of a project
 * @returns {string[]} What keeps the choice from having its effect */
function missing({ mode, queue, reviewer, stopped }) {
  if (mode !== 'needed') {
    return [];
  }
  const texts = [
    !queue &&
      'This project does not use the merge queue, so nothing is left out.',
    queue &&
      !reviewer &&
      'No reviewer is asked which checks a change needs, as review autopilot is paused or strict. Only checks set to After landing are left out.',
    stopped &&
      'Two checks that were left out would have failed, so every check runs for now. Any change to a check below ends this, also one that turns a check up: the other checks can then be left out again.',
  ];
  return texts.flatMap(text => (text ? [text] : []));
}

/** @param {Choices['steps'][number]} step - One check
 * @returns {string} What came of it, beside its name */
const about = ({ name, command, skipped, wrong }) =>
  [
    name !== command && command,
    skipped > 0 && `Left out of ${plural(skipped, 'landing')}`,
    wrong > 0 && `Failed ${plural(wrong, 'time')} although left out`,
  ]
    .filter(Boolean)
    .join(' · ');

const REPAIRS = {
  running: 'repair running',
  landed: 'repair landed',
  person: 'needs you',
};

/** @param {{wrongs:NonNullable<Choices['wrongs']>}} props - Newest first
 * @returns {Markup} One line for each, closed */
export const Wrongs = ({ wrongs }) =>
  html`<${Disclosure} label=${`Failed although left out (${wrongs.length})`}>
    <ul class="known-checks small" aria-label="Failed although left out">
      ${wrongs.map(({ check, at, entry, commit, landed, repair }) => {
        const short = commit.slice(0, 7);
        const rest = [
          !landed && 'caught before landing',
          repair && REPAIRS[repair],
        ].filter(Boolean);
        return html`<li key=${`${commit} ${check}`} class="break-anywhere">
          <span
            >${`${check} · ${shortDay(at)} · `}${entry ? html`<a href=${`#/jobs/${entry}`}>${short}</a>` : short}${rest.map(text => ` · ${text}`)}</span
          >
        </li>`;
      })}
    </ul>
  <//>`;

/** @param {{steps:Choices['steps'],leaving:boolean,disabled:boolean,onChange:(change:Change)=>void}} props - The checks, and whether one can be left out
 * @returns {Markup} One row for each */
const Steps = ({ steps, leaving, disabled, onChange }) => {
  const { items, paging } = useWindowedList(steps, '', STEPS_SHOWN);
  return html`<div>
    <ul class="known-checks" aria-label="Checks of the merge queue">
      ${items.map(
        step =>
          html`<li key=${step.id} class="break-anywhere">
            ${
              leaving
                ? html`<${SelectField}
                    label=${step.name}
                    hint=${about(step) || undefined}
                    options=${WHEN}
                    value=${step.run}
                    disabled=${disabled}
                    onChange=${(/** @type {CheckRunsWhen} */ run) => onChange({ runs: { [step.id]: run } })}
                  />`
                : html`<span>${step.name}</span
                    ><span class="small muted">${about(step)}</span>`
            }
            ${
              leaving &&
              step.run !== 'always' &&
              html`<${CheckField}
                label="Also leave out when work lands without you"
                aria-label=${`Also leave out when work lands without you: ${step.name}`}
                checked=${step.alone}
                disabled=${disabled}
                onChange=${(/** @type {boolean} */ on) => onChange({ alone: { [step.id]: on } })}
              />`
            }
          </li>`
      )}
    </ul>
    ${paging && html`<${PagingFooter} paging=${paging} automatic=${false} moreLabel="Show more" endLabel="All checks shown" />`}
  </div>`;
};

/** What a project checks and can leave out, and the choice of it.
 * @param {{choices:Choices,onChange:(change:Change)=>void,onAnswer?:(check:string,leaveOut:boolean)=>void,busy?:boolean,locked?:boolean}} props - The answer of the API, and whether it is being saved or the viewer may not change it
 * @returns {Markup} The level, then the checks */
export const CheckChoiceList = props => {
  const { choices, onChange, onAnswer = () => {}, busy, locked } = props;
  const { mode, unreadable, record, steps = [] } = choices;
  const { suggested = [], wrongs = [] } = choices;
  if (!steps.length) {
    return html`<p class="muted">
      This project has no checks in its merge queue.
    </p>`;
  }
  const disabled = Boolean(busy || locked || unreadable);
  return html`<div class="stack">
    <${Questions}
      asked=${suggested}
      disabled=${Boolean(busy || locked)}
      onAnswer=${onAnswer}
    />
    <${SelectField}
      label="How much to check"
      options=${LEVELS}
      value=${mode}
      disabled=${disabled}
      hint=${locked ? 'Only an owner can change this.' : undefined}
      onChange=${(/** @type {Choices['mode']} */ next) => onChange({ mode: next })}
    />
    <p>${sentence(choices)}</p>
    ${missing(choices).map(text => html`<${Notice} key=${text} tone="warn">${text}<//>`)}
    <${Steps}
      steps=${steps}
      leaving=${mode === 'needed'}
      disabled=${disabled}
      onChange=${onChange}
    />
    ${wrongs.length > 0 && html`<${Wrongs} wrongs=${wrongs} />`}
    ${record.tried > 0 && html`<p class="small muted">${record.held} of ${plural(record.tried, 'earlier choice')} to leave something out held.</p>`}
    ${
      mode === 'needed' &&
      html`<p class="small muted">
        Vespiary does not know which files a check covers, unless the project’s
        saved list names them under “when”. “When a change needs it” relies on
        the reviewer’s judgement. “After landing” leaves the check out without
        anybody judging the change. A check still runs before landing when the
        change touches what sets up the tests or a file a command names, when
        the check is failing on the target branch, failed earlier in this work
        or was lately wrongly left out, has too few results or usually takes
        under a minute. Work that can land without you runs every check, except
        those you allow above to be left out then.
      </p>`
    }
    <p class="small muted">
      Saving starts the checks of waiting work over and ends a standing
      approval.
    </p>
  </div>`;
};

/** The choice of checks of one project, live.
 * @param {{project:{id:string}}} props - Visible project
 * @returns {Markup} The level and the checks */
export const CheckChoices = ({ project }) => {
  const id = encodeURIComponent(project.id);
  const { data, loading, error, reload } = useResource(
    signal => api.get(`/projects/${id}/check-steps`, { signal }),
    [id],
    { events: ['changed.project', 'merge.updated'] }
  );
  const save = useSubmit(async () => {});
  /** @param {Change} chosen - What somebody chose
   * @returns {Promise<void>} Saved and read again */
  const choose = chosen =>
    save.run(async () => {
      try {
        await api.put(`/projects/${id}/check-steps`, chosen);
      } finally {
        await reload();
      }
    });
  /** @param {string} check - That was asked about
   * @param {boolean} leaveOut - The answer
   * @returns {Promise<void>} Saved and read again */
  const answer = (check, leaveOut) =>
    save.run(async () => {
      try {
        await api.post(`/projects/${id}/check-steps/answer`, {
          check,
          leaveOut,
        });
      } finally {
        await reload();
      }
    });
  return html`<section class="stack" aria-label="What is checked">
    <h3>What is checked before landing</h3>
    <${ErrorNotice} error=${error} retry=${reload} />
    <${FormError} message=${save.error} />
    <${Loaded} loading=${loading} empty=${!data} fallback=${null}>
      ${data?.steps && html`<${CheckChoiceList} choices=${data} busy=${save.busy} locked=${!isAdmin()} onChange=${choose} onAnswer=${answer} />`}
    <//>
  </section>`;
};
