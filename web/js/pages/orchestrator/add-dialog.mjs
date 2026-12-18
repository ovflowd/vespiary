import { useState } from 'preact/hooks';

import { DialogActions, Modal } from '../../components/dialog.mjs';
import { SelectField, TextField } from '../../components/fields.mjs';
import { ModelPicker } from '../../components/model-picker.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { providerOptions, useNodes } from '../../lib/provider-hosts.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

const INITIAL = { id: '', provider: 'claude', model: '', mode: 'tmux' };
const MODE_OPTIONS = [
  { value: 'tmux', label: 'tmux (long-lived session)' },
  { value: 'headless', label: 'headless (one turn per wake-up)' },
];

/**
 * Adds an orchestrator with its own provider, model and mode.
 *
 * @param {{ open: boolean, onClose: () => void, onAdded: (id: string) => void }}
 * props - Whether the dialog is open, and its handlers
 * @returns {Markup} The dialog
 */
export const AddDialog = ({ open, onClose, onAdded }) => {
  const [draft, setDraft] = useState(INITIAL);
  const nodes = useNodes();
  /**
   * @param {string} key - The field
   * @param {string} value - Its new value
   */
  const set = (key, value) =>
    setDraft({
      ...draft,
      ...(key === 'provider' ? { model: '' } : {}),
      [key]: value,
    });
  /** Sends the new orchestrator. */
  const add = async () => {
    try {
      const id = draft.id.trim();
      await api.post('/orchestrators', {
        id,
        provider: draft.provider,
        model: draft.model.trim() || null,
        mode: draft.mode,
      });
      toast(`Orchestrator ${id} added.`, 'ok');
      onAdded(id);
      onClose();
    } catch (error) {
      toast(/** @type {Error} */ (error).message, 'danger');
    }
  };

  return html`<${Modal}
    open=${open}
    title="Add an orchestrator"
    onClose=${onClose}
    onSubmit=${add}
  >
    <${TextField}
      label="Name"
      value=${draft.id}
      onInput=${(/** @type {string} */ value) => set('id', value)}
      hint="Lowercase letters, digits and dashes, such as work or night."
      required=${true}
    />
    <${SelectField}
      label="Provider"
      value=${draft.provider}
      onChange=${(/** @type {string} */ value) => set('provider', value)}
      options=${providerOptions(nodes, draft.provider)}
    />
    <${ModelPicker}
      provider=${draft.provider}
      label="Model"
      value=${draft.model}
      onInput=${(/** @type {string} */ value) => set('model', value)}
    />
    <${SelectField}
      label="Mode"
      value=${draft.mode}
      onChange=${(/** @type {string} */ value) => set('mode', value)}
      options=${MODE_OPTIONS}
    />
    <${DialogActions} onCancel=${onClose} label="Add" />
  <//>`;
};
