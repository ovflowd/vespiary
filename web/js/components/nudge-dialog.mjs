import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { toast } from '../lib/toast.mjs';
import { DialogActions, Modal } from './dialog.mjs';
import { TextField } from './fields/text-field.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Wakes an orchestrator with an optional message.
 *
 * @param {{ id: string, open: boolean, onClose: () => void }} props - The
 * orchestrator, whether the dialog is open, and its close handler
 * @returns {Markup} The dialog
 */
export const NudgeDialog = ({ id, open, onClose }) => {
  const [text, setText] = useState('');
  /** Sends the nudge. */
  const send = async () => {
    try {
      const message = text.trim();
      const result = await api.post(
        `/orchestrators/${encodeURIComponent(id)}/nudge`,
        message ? { text: message } : {}
      );
      toast(
        result?.queued
          ? 'Nudge queued. Check alerts for delivery problems.'
          : 'Nudged.',
        'ok'
      );
      onClose();
      setText('');
    } catch (error) {
      toast(/** @type {Error} */ (error).message, 'danger');
    }
  };

  return html`<${Modal}
    open=${open}
    title=${`Nudge ${id}`}
    onClose=${onClose}
    onSubmit=${send}
  >
    <${TextField}
      label="Message (optional)"
      value=${text}
      onInput=${setText}
      multiline=${true}
      rows=${3}
      hint="Line breaks are preserved. Leave blank for the standard “check your inbox” nudge."
    />
    <${DialogActions} onCancel=${onClose} label="Nudge" />
  <//>`;
};
