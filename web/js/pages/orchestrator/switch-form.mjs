import { useEffect, useState } from 'preact/hooks';

import { confirmAction } from '../../components/dialog.mjs';
import {
  CheckField,
  SelectField,
  TextField,
} from '../../components/fields.mjs';
import { ErrorNotice, FormError, Loading } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { PROVIDERS } from '../../lib/constants.mjs';
import { useResource, useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { loadSection, patchSection } from '../../lib/settings.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

const PROVIDER_OPTIONS = PROVIDERS.map(item => ({
  value: item.id,
  label: item.label,
}));

const MODE_OPTIONS = [
  { value: 'tmux', label: 'tmux (long-lived session)' },
  { value: 'headless', label: 'headless (one turn per wake-up)' },
];

/**
 * Offers to restart the orchestrator after its settings were saved.
 *
 * @returns {Promise<void>}
 */
const offerRestart = async () => {
  const restart = await confirmAction({
    title: 'Saved. Restart the orchestrator now?',
    body: 'The new provider, model or mode is used from the next start. Restarting interrupts its current turn; it resumes from the board, open requests and the queue.',
    confirmLabel: 'Restart now',
  });
  if (restart) {
    await api.post('/orchestrator/restart', {});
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
const SwitchFields = ({ draft, set }) =>
  html`<div class="form-grid">
      <${SelectField}
        label="Provider"
        value=${draft.provider}
        onChange=${(/** @type {string} */ value) => set('provider', value)}
        options=${PROVIDER_OPTIONS}
      />
      <${TextField}
        label="Model"
        value=${draft.model ?? ''}
        onInput=${(/** @type {string} */ value) => set('model', value)}
        placeholder="provider default"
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

/**
 * Provider, model and mode of the orchestrator (settings section
 * `orchestrator`); a change takes effect on restart.
 *
 * @param {{ onSaved: () => void }} props - Called after a save
 * @returns {Markup} The form
 */
export const SwitchForm = ({ onSaved }) => {
  const entry = useResource(() => loadSection('orchestrator'), []);
  const [draft, setDraft] = useState(/** @type {any} */ (null));

  useEffect(() => {
    if (entry.data) {
      setDraft(structuredClone(entry.data.value));
    }
  }, [entry.data]);

  const form = useSubmit(async () => {
    await patchSection(
      'orchestrator',
      {
        provider: draft.provider,
        model: draft.model || null,
        mode: draft.mode,
        enabled: draft.enabled,
      },
      entry.data?.version
    );
    await offerRestart();
    await entry.reload();
    onSaved();
  });

  if (entry.loading || !draft) {
    return html`<${ErrorNotice}
        error=${entry.error}
        retry=${entry.reload}
      />${entry.error ? null : html`<${Loading} />`}`;
  }

  /**
   * @param {string} key - The field
   * @param {unknown} value - Its new value
   */
  const set = (key, value) => setDraft({ ...draft, [key]: value });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <${SwitchFields} draft=${draft} set=${set} />
    <${FormError} message=${form.error} />
    <div class="actions">
      <a class="button" href=${href('/settings/orchestrator')}
        >All orchestrator settings</a
      >
      <button
        type="submit"
        class="primary"
        disabled=${form.busy}
        aria-busy=${form.busy ? 'true' : undefined}
      >
        Save
      </button>
    </div>
  </form>`;
};
