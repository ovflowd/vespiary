import { useState } from 'preact/hooks';

import { SubmitButton } from '../../components/buttons/submit-button.mjs';
import { confirmAction } from '../../components/dialog.mjs';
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

/**
 * Rebase untouched Capacity fields as the shared Swarm version changes. The
 * per-job ceiling is an executor setting, so it saves on its own version.
 * @param {Resource<SettingsEntry | undefined>} entry - The shared stored entry
 * @returns {{
 * draft: Record<string, string | boolean>;
 * change: (key: string) => (value: string | boolean) => void;
 * form: Submission;
 * dirty: boolean;
 * executor: Resource<SettingsEntry> & {replace: (value: SettingsEntry) =>
 * void
 * }}} Editable capacity values, save controls, and executor settings
 */
const useCapacitySettings = entry => {
  const executor = useResource(() => loadSection('executor'), [], {
    events: ['settings.changed'],
    intervalMs: 60_000,
  });
  const [edits, setEdits] = useState(
    /** @type {Record<string, string|boolean>} */ ({})
  );
  const draft = {
    ...entry.data?.value.memory,
    maxConcurrentJobs: entry.data?.value.maxConcurrentJobs,
    memoryMax: executor.data?.value.limits.memoryMax ?? '',
    ...edits,
  };
  const form = useSubmit(async () => {
    const { memoryMax, ...pool } = edits;
    if (memoryMax !== undefined) {
      await patchSection(
        'executor',
        { limits: { memoryMax: String(memoryMax).trim() || null } },
        executor.data?.version
      );
      setEdits(pool);
      await executor.reload();
    }
    if (Object.keys(pool).length > 0) {
      await patchSection(
        'swarm',
        {
          maxConcurrentJobs: Number(draft.maxConcurrentJobs),
          memory: {
            maxTotal: draft.maxTotal,
            reserveForHost: draft.reserveForHost,
            auto: draft.auto,
            pressureAvg10: Number(draft.pressureAvg10),
            loadPerCpu: Number(draft.loadPerCpu),
          },
        },
        entry.data?.version
      );
      await entry.reload();
    }
    setEdits({});
    toast('Capacity settings saved.', 'ok');
  });
  /**
   * @param {string} key - Field name
   * @returns {(value: string | boolean) => void} A setter for the chosen
   * capacity field
   */
  const change = key => (/** @type {string|boolean} */ value) =>
    setEdits(current => ({ ...current, [key]: value }));
  const dirty = Object.keys(edits).length > 0;
  return { draft, change, form, dirty, executor };
};

/**
 * Edit pool and admission values in one form.
 * @param {{draft: ReturnType<typeof useCapacitySettings>['draft'], change: ReturnType<typeof useCapacitySettings>['change']}} props - Draft fields
 * @returns {Markup} Pool fields
 */
const PoolFields = ({ draft, change }) => html`
  <${TextField}
    label="Memory for all jobs"
    hint="A size such as 32G, or a share such as 75%."
    value=${String(draft.maxTotal ?? '')}
    onInput=${change('maxTotal')}
    required
  />
  <${TextField}
    label="Memory left for the host"
    value=${String(draft.reserveForHost ?? '')}
    onInput=${change('reserveForHost')}
    required
  />
  <${TextField}
    label="Most jobs at once"
    hint="Per node. A node can override it with its own capacity."
    type="number"
    min=${0}
    value=${String(draft.maxConcurrentJobs ?? '')}
    onInput=${change('maxConcurrentJobs')}
    required
  />
  <${TextField}
    label="Memory pressure limit (%)"
    hint="New jobs wait while the host spends more of its time than this waiting for memory."
    type="number"
    min=${0.1}
    max=${100}
    step="0.1"
    value=${String(draft.pressureAvg10 ?? '')}
    onInput=${change('pressureAvg10')}
    required
  />
  <${TextField}
    label="Load limit per CPU"
    hint="New jobs wait while the load of the host is higher."
    type="number"
    min=${0.1}
    max=${100}
    step="0.1"
    value=${String(draft.loadPerCpu ?? '')}
    onInput=${change('loadPerCpu')}
    required
  />
  <${CheckField}
    label="Learn how much memory jobs need"
    hint="Vespiary uses the peaks of recent jobs instead of a fixed estimate."
    checked=${draft.auto === true}
    onChange=${change('auto')}
  />
  <${Locked} locked=${!isAdmin()}>
    <${TextField}
      label="Memory per job"
      hint="A size such as 6G. Leave empty for half of the memory for all jobs."
      value=${String(draft.memoryMax ?? '')}
      onInput=${change('memoryMax')}
    />
  <//>
`;

/**
 * Configure the memory pool and its admission guards.
 * @param {{entry: Resource<SettingsEntry | undefined>}} props - The shared Swarm section
 * @returns {Markup} Capacity settings card
 */
export const CapacitySettings = ({ entry }) => {
  const { draft, change, form, dirty, executor } = useCapacitySettings(entry);
  if (entry.loading && !entry.data) {
    return html`<${SkeletonCard} shape="form" label="Loading capacity" />`;
  }
  return html`<${Card} title="Capacity">
    <${ErrorNotice} error=${entry.error} retry=${entry.reload} />
    <${ErrorNotice} error=${executor.error} retry=${executor.reload} />
    ${
      entry.data
        ? html`<form class="form" onSubmit=${form.onSubmit}>
            <${PoolFields} draft=${draft} change=${change} />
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
              <${SubmitButton} busy=${form.busy} disabled=${!dirty}>Save<//>
            </div>
          </form>`
        : null
    }
  <//>`;
};
