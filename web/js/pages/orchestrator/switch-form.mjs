import { useEffect, useState } from 'preact/hooks';

import { confirmAction } from '../../components/dialog.mjs';
import {
  CheckField,
  FormActions,
  SelectField,
} from '../../components/fields.mjs';
import { Icon } from '../../components/icons.mjs';
import { TargetFields } from '../../components/model-picker.mjs';
import { FormError, Loading } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

const MODE_OPTIONS = [
  { value: 'tmux', label: 'tmux (long-lived session)' },
  { value: 'headless', label: 'headless (one turn per wake-up)' },
];

/**
 * Offers to restart an orchestrator after its settings were saved.
 *
 * @param {string} id - The orchestrator
 * @returns {Promise<void>}
 */
export const offerRestart = async id => {
  const restart = await confirmAction({
    title: `Saved. Restart orchestrator ${id} now?`,
    body: 'The change takes effect on restart. Restarting interrupts the current turn. The same provider and account can resume the conversation.',
    confirmLabel: 'Restart now',
  });
  if (restart) {
    await api.post(`/orchestrators/${encodeURIComponent(id)}/restart`, {});
  }

  toast(
    restart
      ? 'Orchestrator restarting.'
      : 'Saved; it applies on the next restart.',
    'ok'
  );
};

/**
 * The provider, model, mode and enabled fields.
 *
 * @param {{ apply:(next:any)=>Promise<void>,draft: any,setDraft:(draft:any)=>void, set: (key: string, value: unknown) => void }} props
 * - The edited section and its setter
 * @returns {Markup} The fields
 */
const SwitchFields = ({ draft, set, setDraft, apply }) => {
  return html`<div class="form-grid">
      <${TargetFields}
        role="orchestrator"
        target=${draft}
        apply=${apply}
        onChange=${setDraft}
      />
      <${SelectField}
        label="Mode"
        value=${draft.mode}
        onChange=${(/** @type {string} */ value) => set('mode', value)}
        options=${MODE_OPTIONS}
      />
    </div>
    <${CheckField}
      label="Run the orchestrator"
      hint="Off keeps it stopped; queued jobs still run."
      checked=${draft.enabled}
      onChange=${(/** @type {boolean} */ value) => set('enabled', value)}
    />`;
};

/**
 * @param {string} id - Orchestrator id
 * @param {any} status - Configured target
 * @returns {ReturnType<typeof useState<any>>} Editable configuration
 */
const useDraft = (id, status) => {
  const [draft, setDraft] = useState(/** @type {any} */ (null));

  const current = status?.configured ?? status;
  useEffect(() => {
    if (status) {
      setDraft({
        provider: current.provider,
        effort: current.effort ?? '',
        model: current.model ?? '',
        mode: current.mode,
        enabled: status.enabled,
      });
    }
  }, [
    id,
    current?.provider,
    current?.model,
    current?.mode,
    current?.effort,
    status?.enabled,
  ]);

  return [draft, setDraft];
};

/**
 * Provider, model, mode and switch of one orchestrator; a change takes effect
 * on restart.
 *
 * @param {{ id: string, status: any, onSaved: () => void }} props - The
 * orchestrator, its status (for the current values) and a save handler
 * @returns {Markup} The form
 */
export const SwitchForm = ({ id, status, onSaved }) => {
  const [draft, setDraft] = useDraft(id, status);
  /** @param {any} patch - Only fields being applied */
  const persist = async patch => {
    await api.patch(`/orchestrators/${encodeURIComponent(id)}`, patch);
    if (patch.enabled ?? status.enabled) {
      await offerRestart(id);
    }
    onSaved();
  };
  /** @param {any} next - Selected model and effort */
  const apply = async next => {
    await persist({ provider: draft.provider, ...next });
    setDraft({ ...draft, ...next });
  };
  const form = useSubmit(async () => {
    await persist({
      provider: draft.provider,
      effort: draft.effort || null,
      model: draft.model || null,
      mode: draft.mode,
      enabled: draft.enabled,
    });
  });

  if (!draft) {
    return html`<${Loading} />`;
  }

  /**
   * @param {string} key - The field
   * @param {unknown} value - Its new value
   */
  const set = (key, value) => setDraft({ ...draft, [key]: value });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <p class="muted">Each change takes effect on restart.</p>
    <${SwitchFields}
      apply=${apply}
      setDraft=${setDraft}
      draft=${draft}
      set=${set}
    />
    <${FormError} message=${form.error} />
    <${FormActions}>
      <a class="button" href=${href('/settings/orchestrator')}
        ><${Icon} name="settings" />All orchestrator settings</a
      >
      <button
        type="submit"
        class="primary"
        disabled=${form.busy}
        aria-busy=${form.busy ? 'true' : undefined}
      >
        Save
      </button>
    <//>
  </form>`;
};
