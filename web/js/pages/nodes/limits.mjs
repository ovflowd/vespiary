import { useState } from 'preact/hooks';

import { SubmitButton } from '../../components/buttons/submit-button.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { Notice } from '../../components/notice.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { api } from '../../lib/api.mjs';
import { bytes } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** How often the dialog asks whether the node has taken what was set. */
const REFRESH_MS = 5000;

const GROUPS = /** @type {const} */ ({
  Jobs: [
    [
      'jobs',
      'Jobs at once',
      'Agent jobs and CI share slots. Linux normally allows one check run per 8 CPU threads (minimum 2).',
      'Set 0 to pause new jobs. A job keeps its slot while it waits for or runs checks. Checks start anyway after 10 minutes of waiting, or 20 minutes in total per job.',
    ],
  ],
  Memory: [
    [
      'maxTotal',
      'Memory for all jobs',
      'Size or share of RAM',
      'Enter a size such as 32G or a percentage such as 75%.',
    ],
    [
      'reserveForHost',
      'Memory left for the host',
      'Size or share of RAM',
      'Keep memory free for the system and other work, for example 4G or 10%.',
    ],
    [
      'memoryMax',
      'Memory per job',
      'Size, for example 8G',
      'This caps how much memory a single job can use.',
    ],
  ],
  Processor: [
    [
      'cores',
      'Processor cores per job',
      'Default core count',
      'A project or job can request a different number of cores.',
    ],
    [
      'tasksMax',
      'Processes per job',
      'Includes threads',
      'Each thread counts toward the process limit.',
    ],
    [
      'loadPerCpu',
      'Processor load limit',
      'One-minute load per core',
      'The node pauses new jobs above this load. On 4 cores, 1.5 means a total load of 6.',
    ],
  ],
});

const FIELDS = Object.values(GROUPS).flat();

const NUMBERS = new Set(['jobs', 'cores', 'tasksMax', 'loadPerCpu']);

/** What an unset value means, where it is not a number. */
const UNSET = { memoryMax: 'half of the job memory', cores: 'no limit' };

/**
 * @param {string} key - The field
 * @param {unknown} value - A value as the node reports it
 * @returns {string} It in words
 */
const words = (key, value) => {
  if (value === null || value === undefined) {
    return UNSET[/** @type {keyof typeof UNSET} */ (key)] ?? 'not set';
  }

  // A size held by the installed unit comes in bytes.
  return key === 'memoryMax' && /^\d+$/.test(String(value))
    ? bytes(Number(value))
    : String(value);
};

/**
 * @param {string} key - The field
 * @param {{ report: any, pool: any }} node - What the node says it runs with,
 * and its latest memory reading
 * @returns {string} What holds now, and what clearing the field gives
 */
const inForce = (key, { report, pool }) => {
  const now = words(key, report.inForce[key]);
  const own = words(key, report.own[key]);
  const kernel =
    key === 'maxTotal' && pool?.enforcedMax
      ? ` The system holds jobs at ${bytes(pool.enforcedMax)}.`
      : '';

  return `Now ${now}${own === now ? '' : `, the node's own ${own}`}.${kernel}`;
};

/**
 * What the installed unit bounds a job to, which the dashboard cannot raise.
 *
 * @param {{ report: any }} props - The node's report
 * @returns {Markup} The line, or nothing without an installed unit
 */
const RootBounds = ({ report: { unit } }) => {
  if (!unit) {
    return null;
  }

  const bounds = [
    unit.memoryMax && `${bytes(unit.memoryMax)} of memory`,
    unit.cpuQuota && `${unit.cpuQuota} of a processor core`,
    unit.tasksMax && `${unit.tasksMax} processes`,
  ].filter(Boolean);

  return bounds.length
    ? html`<p class="muted small">
        The installed service allows a job ${bounds.join(', ')}. Only root can
        change that, by running <code>vespiary install service</code> on the
        node.
      </p>`
    : null;
};

/**
 * @param {{ report: any }} props - The node's report
 * @returns {Markup} Which set values the installed unit holds lower
 */
const AboveBounds = ({ report }) => {
  const names = FIELDS.filter(([key]) => report.above.includes(key));

  return names.length
    ? html`<${Notice} tone="warn">
        ${names.map(([key, label]) => html`<div key=${key}>${label} is set above what the installed service allows, so ${words(key, report.inForce[key])} applies.</div>`)}
      <//>`
    : null;
};

/**
 * @param {Record<string, unknown>} first - Values
 * @param {Record<string, unknown>} second - Others
 * @returns {boolean} Whether they set the same
 */
const sameValues = (first, second) =>
  FIELDS.every(([key]) => first[key] === second[key]);

/**
 * Whether the node runs with what is set.
 *
 * @param {{ node: any, values: Record<string, unknown>, report: any }} props
 * - The node, what is set and what it says
 * @returns {Markup} What keeps it from that, if anything does
 */
const Status = ({ node, values, report }) => {
  if (report.problem) {
    return html`<${Notice} tone="danger" role="alert"
      >${node.name} takes none of these. ${report.problem}<//
    >`;
  }

  if (sameValues(values, report.applied)) {
    return null;
  }

  const offline = node.health === 'stale' || node.health === 'asleep';

  return html`<${Notice} role="status"
    >${offline ? `${node.name} is offline. It takes these when it is back.` : `Waiting for ${node.name} to take these.`}<//
  >`;
};

/**
 * @param {Record<string, string>} draft - The form's texts
 * @returns {Record<string, string | number>} The values it sets: an empty
 * field stays the node's own
 */
const valuesOf = draft =>
  Object.fromEntries(
    Object.entries(draft)
      .map(([key, text]) => [key, text.trim()])
      .filter(([, text]) => text !== '')
      .map(([key = '', text = '']) => [
        key,
        NUMBERS.has(key) ? Number(text) : text.toUpperCase(),
      ])
  );

/**
 * @param {{ node: any, report: any, draft: Record<string, string>,
 * errors: Record<string, string>,
 * edit: (key: string, text: string) => void }} props - The node, its report,
 * the form's state and what the server refused
 * @returns {Markup} One input for each value
 */
const Inputs = ({ node, report, draft, errors, edit }) =>
  Object.entries(GROUPS).map(
    ([name, fields]) =>
      html`<fieldset class="form-grid" key=${name}>
        <legend>${name}</legend>
        ${fields
          .filter(
            // The installed unit holds the task limit of an isolated job.
            ([key]) => key !== 'tasksMax' || !report.isolated
          )
          .map(
            ([key, label, hint, detail]) =>
              html`<${TextField}
                key=${key}
                label=${label}
                type=${NUMBERS.has(key) ? 'number' : 'text'}
                step=${key === 'loadPerCpu' || key === 'cores' ? 'any' : undefined}
                min=${NUMBERS.has(key) ? 0 : undefined}
                value=${draft[key] ?? ''}
                placeholder=${words(key, report.inForce[key])}
                hint=${html`<${Tooltip}
                  content=${`${inForce(key, { report, pool: node.pool })} ${detail}`}
                >
                  <button type="button" class="meter-detail">${hint}</button>
                <//>`}
                error=${errors[key]}
                onInput=${(/** @type {string} */ text) => edit(key, text)}
              />`
          )}
      </fieldset>`
  );

/**
 * @param {{ node: any, values: Record<string, unknown>, report: any,
 * saved: () => Promise<unknown> }} props - The node, what is set, what it
 * says, and a reload after a change
 * @returns {Markup} The form
 */
const LimitsForm = ({ node, values, report, saved }) => {
  const [draft, setDraft] = useState(() =>
    Object.fromEntries(
      Object.entries(values)
        // Set before the node had an agent user, it would refuse every save.
        .filter(([key]) => key !== 'tasksMax' || !report.isolated)
        .map(([key, value]) => [key, String(value)])
    )
  );
  /** @param {Record<string, unknown>} next - What to set */
  const save = async next => {
    await api.put(`/nodes/${encodeURIComponent(node.id)}/limits`, next);
    toast(`Saved for ${node.name}.`, 'ok');
    await saved();
  };
  const form = useSubmit(() => save(valuesOf(draft)));
  const dirty = !sameValues(valuesOf(draft), values);

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <${Inputs}
      node=${node}
      report=${report}
      draft=${draft}
      errors=${form.errors}
      edit=${(/** @type {string} */ key, /** @type {string} */ text) => setDraft(current => ({ ...current, [key]: text }))}
    />
    <${FormError}
      message=${Object.keys(form.errors).length ? null : form.error}
    />
    <${RootBounds} report=${report} />
    <div class="actions control-row">
      <button
        type="button"
        disabled=${form.busy || Object.keys(values).length === 0}
        onClick=${() => void form.run(() => save({}))}
      >
        Use the node's own
      </button>
      <${SubmitButton} busy=${form.busy} disabled=${!dirty}>Save<//>
    </div>
  </form>`;
};

/**
 * The gear of a node: jobs at once, memory and cores, set from here over its
 * config.yaml, and what it really holds jobs to.
 *
 * @param {{ node: any, reload: () => Promise<void> }} props - The node and a
 * reload of the page
 * @returns {Markup} The dialog's content
 */
export const NodeLimits = ({ node, reload }) => {
  const limits = useResource(
    signal =>
      api.get(`/nodes/${encodeURIComponent(node.id)}/limits`, { signal }),
    [node.id],
    { intervalMs: REFRESH_MS }
  );
  const { values, report } = limits.data ?? {};

  if (!limits.data) {
    return limits.error
      ? html`<${ErrorNotice} error=${limits.error} retry=${limits.reload} />`
      : html`<${SkeletonCard} shape="form" label="Loading settings" />`;
  }

  if (!report) {
    return html`<${Notice} tone="warn"
      >Update ${node.name} to change these here: its version does not take them
      yet.<//
    >`;
  }

  return html`<div class="stack node-limits">
    <p class="muted small">
      An empty field keeps the node's own setting. Changes need no restart.
    </p>
    <${Status} node=${node} values=${values} report=${report} />
    <${AboveBounds} report=${report} />
    <${LimitsForm}
      key=${JSON.stringify(values)}
      node=${node}
      values=${values}
      report=${report}
      saved=${async () => {
        await limits.reload();
        await reload();
      }}
    />
  </div>`;
};
