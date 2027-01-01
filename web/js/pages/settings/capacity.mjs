import { SubmitButton } from '../../components/buttons/submit-button.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { DraftConflict, DraftStatus } from '../../components/draft-status.mjs';
import { CheckField } from '../../components/fields/check-field.mjs';
import { Locked } from '../../components/fields/form-lock.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Card } from '../../components/ui/card.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin, mayEverywhere } from '../../lib/rights.mjs';
import { loadSection, patchSection } from '../../lib/settings.mjs';
import { toast } from '../../lib/toast.mjs';
import { useDraftForm } from '../../lib/use-draft-form.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';

/**
 * @import {
 *   Submission,
 *   Markup,
 *   Resource,
 *   SettingsEntry,
 * } from '../../types.d.ts'
 */

/**
 * Clear rolling samples after confirmation.
 * @returns {Promise<void>}
 */
const resetHistory = async () => {
  const ok = await confirmAction({
    title: 'Forget how much memory jobs need?',
    body: 'Vespiary uses its default estimate until it has seen new jobs.',
    confirmLabel: 'Reset',
    danger: true,
  });
  if (!ok) {
    return;
  }
  try {
    await api.post('/capacity/reset', {});
    toast('Memory estimates reset.', 'ok');
  } catch (error) {
    toast(/** @type {Error} */ (error).message, 'danger');
  }
};

/** The labels of the pool's fields, which the Swarm section holds. */
const POOL = {
  'memory.maxTotal': 'Memory for all jobs',
  'memory.reserveForHost': 'Memory left for the host',
  maxConcurrentJobs: 'Most jobs at once',
  'memory.pressureAvg10': 'Memory pressure limit (%)',
  'memory.loadPerCpu': 'Load limit per CPU',
  'memory.auto': 'Learn how much memory jobs need',
};

/** The label of the per-job ceiling, which the Executor section holds. */
const CEILING = { 'limits.memoryMax': 'Memory per job' };

/**
 * @param {string} section - Settings section
 * @param {Resource<SettingsEntry | undefined>} entry - Its stored value
 * @param {Record<string, string>} labels - What this card edits of it
 * @returns {ReturnType<typeof useDraftForm>} A draft that notices changes made
 * elsewhere
 */
const useCapacityDraft = (section, entry, labels) =>
  useDraftForm({
    key: 'capacity',
    entityId: section,
    serverValue: entry.data?.value ?? {},
    revision: entry.data?.version,
    fields: Object.fromEntries(Object.keys(labels).map(path => [path, {}])),
  });

/**
 * @param {string} section - Settings section
 * @param {Record<string, unknown>} patch - Its edits
 * @param {unknown} revision - The version they were made on
 * @returns {Promise<{ value: any, revision: number }>} The stored section
 */
const saveCapacity = async (section, patch, revision) => {
  const { value, version } = await patchSection(
    section,
    patch,
    /** @type {number | undefined} */ (revision)
  );
  return { value, revision: version };
};

/**
 * Keep edits over live settings. The per-job ceiling is an executor setting,
 * so it saves on its own version.
 * @param {Resource<SettingsEntry | undefined>} entry - The shared stored entry
 * @returns {{
 * pool: ReturnType<typeof useDraftForm>;
 * ceiling: ReturnType<typeof useDraftForm>;
 * form: Submission;
 * executor: Resource<SettingsEntry>
 * }} The two drafts, their shared save and the executor settings
 */
const useCapacitySettings = entry => {
  const executor = useResource(() => loadSection('executor'), [], {
    events: ['settings.changed'],
    intervalMs: 60_000,
  });
  const pool = useCapacityDraft('swarm', entry, POOL);
  const ceiling = useCapacityDraft('executor', executor, CEILING);
  const form = useSubmit(async () => {
    const savedCeiling = await ceiling.save(({ patch, revision }) => {
      const memoryMax = patch.limits.memoryMax?.trim() || null;
      return saveCapacity('executor', { limits: { memoryMax } }, revision);
    });
    if (savedCeiling) {
      await executor.reload();
    }
    const savedPool = await pool.save(({ patch, revision }) =>
      saveCapacity('swarm', patch, revision)
    );
    if (savedPool) {
      await entry.reload();
    }
    if (!ceiling.isDirty() && !pool.isDirty()) {
      toast('Capacity settings saved.', 'ok');
    }
  });
  return { pool, ceiling, form, executor };
};

/**
 * @param {(value: any) => void} change - Field setter
 * @returns {(text: string) => void} The input handler of a required number
 */
const numeric = change => text => change(text === '' ? '' : Number(text));

/**
 * Edit pool and admission values in one form.
 * @param {Pick<ReturnType<typeof useCapacitySettings>, 'pool' | 'ceiling'>} props - Draft fields
 * @returns {Markup} Pool fields
 */
const PoolFields = ({ pool, ceiling }) => html`
  <${TextField}
    label=${POOL['memory.maxTotal']}
    hint="A size such as 32G, or a share such as 75%."
    value=${String(pool.valueOf('memory.maxTotal') ?? '')}
    onInput=${pool.set('memory.maxTotal')}
    required
  />
  <${TextField}
    label=${POOL['memory.reserveForHost']}
    value=${String(pool.valueOf('memory.reserveForHost') ?? '')}
    onInput=${pool.set('memory.reserveForHost')}
    required
  />
  <${TextField}
    label=${POOL.maxConcurrentJobs}
    hint="Per node. A node's gear on the Nodes page can set another."
    type="number"
    min=${0}
    value=${String(pool.valueOf('maxConcurrentJobs') ?? '')}
    onInput=${numeric(pool.set('maxConcurrentJobs'))}
    required
  />
  <${TextField}
    label=${POOL['memory.pressureAvg10']}
    hint="New jobs wait while the host spends more of its time than this waiting for memory."
    type="number"
    min=${0.1}
    max=${100}
    step="0.1"
    value=${String(pool.valueOf('memory.pressureAvg10') ?? '')}
    onInput=${numeric(pool.set('memory.pressureAvg10'))}
    required
  />
  <${TextField}
    label=${POOL['memory.loadPerCpu']}
    hint="New jobs wait while the load of the host is higher."
    type="number"
    min=${0.1}
    max=${100}
    step="0.1"
    value=${String(pool.valueOf('memory.loadPerCpu') ?? '')}
    onInput=${numeric(pool.set('memory.loadPerCpu'))}
    required
  />
  <${CheckField}
    label=${POOL['memory.auto']}
    hint="Vespiary uses the peaks of recent jobs instead of a fixed estimate."
    checked=${pool.valueOf('memory.auto') === true}
    onChange=${pool.set('memory.auto')}
  />
  <${Locked} locked=${!isAdmin()}>
    <${TextField}
      label=${CEILING['limits.memoryMax']}
      hint="A size such as 6G. Leave empty for half of the memory for all jobs."
      value=${String(ceiling.valueOf('limits.memoryMax') ?? '')}
      onInput=${(/** @type {string} */ next) => ceiling.set('limits.memoryMax')(next || null)}
    />
  <//>
`;

/**
 * @param {{ form: ReturnType<typeof useDraftForm>, labels: Record<string, string> }} props - A draft and the labels of its fields
 * @returns {Markup} What changed elsewhere, to keep or take over
 */
const Conflicts = ({ form, labels }) =>
  html`<${DraftStatus} form=${form} conflicts=${false} /> ${form.conflicts.map(
      path =>
        html`<${DraftConflict}
          key=${path}
          form=${form}
          path=${path}
          label=${labels[path]}
        />`
    )}`;

/**
 * Configure the memory pool and its admission guards.
 * @param {{entry: Resource<SettingsEntry | undefined>}} props - The shared Swarm section
 * @returns {Markup} Capacity settings card
 */
export const CapacitySettings = ({ entry }) => {
  const { pool, ceiling, form, executor } = useCapacitySettings(entry);
  const dirty = pool.dirty || ceiling.dirty;
  if (entry.loading && !entry.data) {
    return html`<${SkeletonCard} shape="form" label="Loading capacity" />`;
  }
  return html`<${Card} title="Capacity">
    <${ErrorNotice} error=${entry.error} retry=${entry.reload} />
    <${ErrorNotice} error=${executor.error} retry=${executor.reload} />
    ${
      entry.data
        ? html`<form class="form" onSubmit=${form.onSubmit}>
            <${PoolFields} pool=${pool} ceiling=${ceiling} />
            <${Conflicts} form=${ceiling} labels=${CEILING} />
            <${Conflicts} form=${pool} labels=${POOL} />
            <${FormError} message=${form.error} />
            <div class="actions control-row">
              ${
                mayEverywhere('operate') &&
                html`<button
                  type="button"
                  class="ghost flush-start"
                  onClick=${resetHistory}
                >
                  Reset what it learned
                </button>`
              }
              <span class="spacer"></span>
              <div class="row control-row">
                <button
                  type="button"
                  onClick=${() => {
                    ceiling.discard();
                    pool.discard();
                  }}
                  disabled=${!dirty}
                >
                  Discard
                </button>
                <${SubmitButton} busy=${form.busy} disabled=${!dirty}>Save<//>
              </div>
            </div>
          </form>`
        : null
    }
  <//>`;
};
