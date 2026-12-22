import { DialogActions, Modal } from '../../components/dialog.mjs';
import { SelectField, TextField } from '../../components/fields.mjs';
import { TargetFields } from '../../components/model-picker.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { draftFields, useDraftForm } from '../../lib/use-draft-form.mjs';

/** @import { Markup } from '../../types.d.ts' */

const INITIAL = {
  id: '',
  account: '',
  accountFailover: false,
  provider: 'claude',
  model: '',
  effort: '',
  mode: 'tmux',
};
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
          await api.post('/orchestrators', {
            ...values,
            id,
            account: values.account || null,

            effort: values.effort || null,
            model: values.model?.trim() || null,
          });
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
    <${DialogActions} disabled=${edits.busy} onCancel=${onClose} label="Add" />
  <//>`;
};
