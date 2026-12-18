import { useEffect, useState } from 'preact/hooks';

import { confirmAction } from '../../components/dialog.mjs';
import {
  CheckField,
  FormActions,
  SelectField,
} from '../../components/fields.mjs';
import { Icon } from '../../components/icons.mjs';
import { ModelPicker } from '../../components/model-picker.mjs';
import { FormError, Loading } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { providerOptions, useNodes } from '../../lib/provider-hosts.mjs';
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
const offerRestart = async id => {
  const restart = await confirmAction({
    title: `Saved. Restart orchestrator ${id} now?`,
    body: 'The new provider, model or mode is used from the next start. Restarting interrupts its current turn; it resumes from the board, open requests and the queue.',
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
 * @param {{ draft: any, set: (key: string, value: unknown) => void }} props
 * - The edited section and its setter
 * @returns {Markup} The fields
 */
const SwitchFields = ({ draft, set }) => {
  const nodes = useNodes();

  return html`<div class="form-grid">
      <${SelectField}
        label="Provider"
        value=${draft.provider}
        onChange=${(/** @type {string} */ value) => set('provider', value)}
        options=${providerOptions(nodes, draft.provider)}
      />
      <${ModelPicker}
        provider=${draft.provider}
        label="Model"
        value=${draft.model ?? ''}
        onInput=${(/** @type {string} */ value) => set('model', value)}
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
 * Provider, model, mode and switch of one orchestrator; a change takes effect
 * on restart.
 *
 * @param {{ id: string, status: any, onSaved: () => void }} props - The
 * orchestrator, its status (for the current values) and a save handler
 * @returns {Markup} The form
 */
export const SwitchForm = ({ id, status, onSaved }) => {
  const [draft, setDraft] = useState(/** @type {any} */ (null));

  useEffect(() => {
    if (status) {
      setDraft({
        provider: status.provider,
        model: status.model ?? '',
        mode: status.mode,
        enabled: status.enabled,
      });
    }
  }, [id, status?.provider, status?.model, status?.mode, status?.enabled]);

  const form = useSubmit(async () => {
    await api.patch(`/orchestrators/${encodeURIComponent(id)}`, {
      provider: draft.provider,
      model: draft.model || null,
      mode: draft.mode,
      enabled: draft.enabled,
    });
    await offerRestart(id);
    onSaved();
  });

  if (!draft) {
    return html`<${Loading} />`;
  }

  /**
   * @param {string} key - The field
   * @param {unknown} value - Its new value
   */
  const set = (key, value) =>
    setDraft({
      ...draft,
      ...(key === 'provider' ? { model: '' } : {}),
      [key]: value,
    });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <${SwitchFields} draft=${draft} set=${set} />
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
