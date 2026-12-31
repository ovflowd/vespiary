import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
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
      await api.post(
        `/orchestrators/${encodeURIComponent(id)}/nudge`,
        message ? { text: message } : {}
      );
      toast('Nudged.', 'ok');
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
    ${
      // Text reaches the session's prompt: an owner's.
      isAdmin()
        ? html`<${TextField}
            label="Message (optional)"
            value=${text}
            onInput=${setText}
            multiline=${true}
            rows=${3}
            hint="Typed into its session as a one-line wake-up. Empty sends the standard “check your inbox” nudge."
          />`
        : html`<p>It gets the standard “check your inbox” nudge.</p>`
    }
    <${DialogActions} onCancel=${onClose} label="Nudge" />
  <//>`;
};
