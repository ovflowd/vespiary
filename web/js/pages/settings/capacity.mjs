import { useEffect, useState } from 'preact/hooks';

import { confirmAction } from '../../components/dialog.mjs';
import {
  CheckField,
  FormActions,
  TextField,
} from '../../components/fields.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Card, ErrorNotice, FormError } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource, useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { loadSection, patchSection } from '../../lib/settings.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import {Markup, Resource, SettingsEntry} from '../../types.d.ts' */

/**
 * Clear rolling samples after confirmation.
 * @returns {Promise<void>}
 */
const resetHistory = async () => {
  const ok = await confirmAction({
    title: 'Reset learned memory estimates?',
    body: 'Vespiary will use the default estimate until it records new peaks.',
    confirmLabel: 'Reset estimates',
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
 * Edit the independent per-job ceiling without replacing other executor limits.
 * @returns {Markup} Ceiling control
 */
const PerJobCeiling = () => {
  const entry = useResource(() => loadSection('executor'), []);
  const [ceiling, setCeiling] = useState('');
  useEffect(
    () => setCeiling(entry.data?.value.limits.memoryMax ?? ''),
    [entry.data]
  );
  const form = useSubmit(async () => {
    await patchSection(
      'executor',
      {
        limits: { memoryMax: ceiling.trim() || null },
      },
      entry.data?.version
    );
    toast('Per-job ceiling saved.', 'ok');
    await entry.reload();
  });
  return html`<${ErrorNotice} error=${entry.error} retry=${entry.reload} /> ${
      entry.data
        ? html`<form class="form" onSubmit=${form.onSubmit}>
            <${TextField}
              label="Per-job ceiling"
              value=${ceiling}
              onInput=${setCeiling}
              hint="Use a size such as 6G. Leave blank for half the pool."
            />
            <${FormError} message=${form.error} />
            <${FormActions}
              ><button type="submit" disabled=${form.busy}>
                Save ceiling
              </button><//
            >
          </form>`
        : null
    }`;
};

/**
 * Rebase untouched Capacity fields as the shared Swarm version changes.
 * @param {Resource<SettingsEntry | undefined>} entry - The shared stored entry
 */
const useCapacitySettings = entry => {
  const [edits, setEdits] = useState(
    /** @type {Record<string, string|boolean>} */ ({})
  );
  const draft = {
    ...entry.data?.value.memory,
    maxConcurrentJobs: entry.data?.value.maxConcurrentJobs,
    ...edits,
  };
  const form = useSubmit(async () => {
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
    toast('Capacity settings saved.', 'ok');
    await entry.reload();
    setEdits({});
  });
  /** @param {string} key - Field name */
  const change = key => (/** @type {string|boolean} */ value) =>
    setEdits(current => ({ ...current, [key]: value }));
  return { draft, change, form };
};

/**
 * Edit pool and admission values in one form.
 * @param {{draft: ReturnType<typeof useCapacitySettings>['draft'], change: ReturnType<typeof useCapacitySettings>['change']}} props - Draft fields
 * @returns {Markup} Pool fields
 */
const PoolFields = ({ draft, change }) => html`
  <${TextField}
    label="Pool maximum"
    hint="Use a size such as 32G or a percentage such as 75%."
    value=${String(draft.maxTotal ?? '')}
    onInput=${change('maxTotal')}
    required
  />
  <${TextField}
    label="Host reserve"
    value=${String(draft.reserveForHost ?? '')}
    onInput=${change('reserveForHost')}
    required
  />
  <${TextField}
    label="Max concurrent jobs"
    type="number"
    min=${0}
    value=${String(draft.maxConcurrentJobs ?? '')}
    onInput=${change('maxConcurrentJobs')}
    required
  />
  <${TextField}
    label="Memory PSI threshold (%)"
    type="number"
    min=${0.1}
    max=${100}
    step="0.1"
    value=${String(draft.pressureAvg10 ?? '')}
    onInput=${change('pressureAvg10')}
    required
  />
  <${TextField}
    label="Load threshold per CPU"
    type="number"
    min=${0.1}
    max=${100}
    step="0.1"
    value=${String(draft.loadPerCpu ?? '')}
    onInput=${change('loadPerCpu')}
    required
  />
  <${CheckField}
    label="Auto"
    hint="Learn memory estimates from recent job peaks."
    checked=${draft.auto === true}
    onChange=${change('auto')}
  />
`;

/**
 * Configure the memory pool and its admission guards.
 * @param {{entry: Resource<SettingsEntry | undefined>}} props - The shared Swarm section
 * @returns {Markup} Capacity settings card
 */
export const CapacitySettings = ({ entry }) => {
  const { draft, change, form } = useCapacitySettings(entry);
  if (entry.loading && !entry.data) {
    return html`<${SkeletonCard} shape="form" label="Loading capacity" />`;
  }
  return html`<${Card} title="Capacity">
    <${ErrorNotice} error=${entry.error} retry=${entry.reload} />
    ${
      entry.data
        ? html`<form class="form" onSubmit=${form.onSubmit}>
            <${PoolFields} draft=${draft} change=${change} />
            <${FormError} message=${form.error} />
            <${FormActions}>
              <button type="submit" class="primary" disabled=${form.busy}>
                Save capacity
              </button>
              <button type="button" onClick=${resetHistory}>
                Reset learned estimates
              </button>
            <//>
          </form>`
        : null
    }
    <${PerJobCeiling} />
  <//>`;
};
