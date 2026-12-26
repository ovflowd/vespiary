import { DialogActions, Modal } from '../../components/dialog.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { TargetFields } from '../../components/model-picker.mjs';
import { ProviderFallback } from '../../components/provider-fallback.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { MODE_OPTIONS } from '../../lib/setting-names.mjs';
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

/**
 * @param {any} draft - The form's values, empty where nothing was chosen
 * @returns {Omit<typeof INITIAL, 'account' | 'effort' | 'model' | 'fallbacks'> & {
 * account: string | null; effort: string | null; model: string | null;
 * fallbacks: object | null
 * }} The creation payload with blank target fields converted to null
 */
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
