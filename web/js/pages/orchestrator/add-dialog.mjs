import { DialogActions, Modal } from '../../components/dialog.mjs';
import { SelectField, TextField } from '../../components/fields.mjs';
import { TargetFields } from '../../components/model-picker.mjs';
import { ProviderFallback } from '../../components/provider-fallback.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { draftFields, useDraftForm } from '../../lib/use-draft-form.mjs';

/** @import { Markup } from '../../types.d.ts' */

const INITIAL = {
  id: '',
  account: '',
  accountFailover: false,
  fallbacks: null,
  provider: 'claude',
  model: '',
  effort: '',
  mode: 'tmux',
};
const MODE_OPTIONS = [
  { value: 'tmux', label: 'tmux (long-lived session)' },
  { value: 'headless', label: 'headless (one turn per wake-up)' },
];

/** @param {any} draft - The form's values, empty where nothing was chosen */
const orchestratorOf = ({ account, effort, model, ...draft }) => ({
  ...draft,
  account: account || null,
  effort: effort || null,
  model: model?.trim() || null,
});

/**
 * Adds an orchestrator with its own provider, model and mode.
 *
 * @param {{ open: boolean, onClose: () => void, onAdded: (id: string) => void }}
 * props - Whether the dialog is open, and its handlers
 * @returns {Markup} The dialog
 */
export const AddDialog = ({ open, onClose, onAdded }) => {
  const edits = useDraftForm({
    key: 'orchestrator-create',
    serverValue: INITIAL,
    fields: draftFields(INITIAL),
  });
  const draft = edits.values;
  /** Sends the new orchestrator. */
  const add = async () => {
    try {
      const id = draft.id.trim();
      const saved = await edits.save(
        async ({ values }) => {
          await api.post('/orchestrators', { ...orchestratorOf(values), id });
        },
        { reset: true }
      );
      if (saved) {
        toast(`Orchestrator ${id} added.`, 'ok');
        if (!edits.isDirty()) {
          onAdded(id);
          onClose();
        }
      }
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
      onInput=${edits.set('id')}
      hint="Lowercase letters, digits and dashes, such as work or night."
      required=${true}
    />
    <${TargetFields}
      role="orchestrator"
      target=${draft}
      onChange=${edits.replace}
    />
    <${SelectField}
      label="Mode"
      value=${draft.mode}
      onChange=${edits.set('mode')}
      options=${MODE_OPTIONS}
    />
    <${ProviderFallback} target=${draft} onChange=${edits.replace} />
    <${DialogActions} disabled=${edits.busy} onCancel=${onClose} label="Add" />
  <//>`;
};
