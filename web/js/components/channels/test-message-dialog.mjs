import { useState } from 'preact/hooks';

import { html } from '../../lib/html.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { DialogActions, Modal } from '../dialog.mjs';
import { MarkdownField } from '../markdown-field.mjs';
import { sendChannelTest } from './channel-requests.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Sends a test message to the channel's group.
 *
 * @param {{ channel: any, open: boolean, onClose: () => void }} props - The
 * channel, whether the dialog is open, and its close handler
 * @returns {Markup} The dialog
 */
export const TestMessageDialog = ({ channel, open, onClose }) => {
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState('Hello from Vespiary');
  /** Sends the message and reports the outcome as a toast. */
  const send = async () => {
    setBusy(true);
    try {
      const result = await sendChannelTest(channel.id, text);
      const failed = result?.ok === false;
      toast(
        result?.detail ?? (failed ? 'The test failed.' : 'Test message sent.'),
        failed ? 'danger' : 'ok'
      );
      if (!failed) {
        onClose();
      }
    } catch (caught) {
      toastError(caught);
    } finally {
      setBusy(false);
    }
  };

  return html`<${Modal}
    open=${open}
    title="Send a test message"
    onClose=${onClose}
    busy=${busy}
    onSubmit=${send}
  >
    <${MarkdownField}
      plain
      label="Message"
      value=${text}
      onInput=${setText}
      rows=${3}
    />
    <p class="muted small">Sent to the channel's group.</p>
    <${DialogActions} onCancel=${onClose} label="Send" />
  <//>`;
};
