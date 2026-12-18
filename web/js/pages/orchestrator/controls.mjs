import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import {
  confirmAction,
  DialogActions,
  Modal,
} from '../../components/dialog.mjs';
import { TextField } from '../../components/fields.mjs';
import { Icon } from '../../components/icons.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @typedef {'start' | 'stop' | 'restart'} Control */

/** What the toast says while each control runs. */
export const CONTROL_PROGRESS = {
  start: 'starting',
  stop: 'stopping',
  restart: 'restarting',
};

/**
 * Starts, stops or restarts an orchestrator; stopping and restarting ask
 * first.
 *
 * @param {string} id - The orchestrator
 * @param {Control} action - What to do
 * @returns {Promise<boolean>} False when the user backed out
 */
export const controlOrchestrator = async (id, action) => {
  const base = encodeURIComponent(id);
  if (action === 'start') {
    await api.post(`/orchestrators/${base}/start`, {});

    return true;
  }

  const ok = await confirmAction(
    action === 'stop'
      ? {
          title: `Stop orchestrator ${id}?`,
          body: 'Queued jobs keep running on the swarm, but it coordinates nothing until it starts again.',
          confirmLabel: 'Stop',
          danger: true,
        }
      : {
          title: `Restart orchestrator ${id}?`,
          body: 'Its current turn is interrupted; it resumes from the board, open requests and the queue.',
          confirmLabel: 'Restart',
          danger: false,
        }
  );
  if (!ok) {
    return false;
  }

  if (action === 'stop') {
    await api.post(`/orchestrators/${base}/stop`, {});
  } else {
    await api.post(`/orchestrators/${base}/restart`, {});
  }

  return true;
};

/**
 * Removes an orchestrator after asking.
 *
 * @param {string} id - The orchestrator
 * @returns {Promise<boolean>} False when the user backed out
 */
export const removeOrchestrator = async id => {
  const ok = await confirmAction({
    title: `Remove orchestrator ${id}?`,
    body: 'Its session ends and its token is revoked. The requests and jobs it held move to the others.',
    confirmLabel: 'Remove',
    danger: true,
  });
  if (!ok) {
    return false;
  }

  await api.del(`/orchestrators/${encodeURIComponent(id)}`);
  toast(`Orchestrator ${id} removed.`, 'ok');

  return true;
};

/**
 * The start, restart, stop and nudge buttons of one orchestrator.
 *
 * @param
 * {{ control: (action: Control) => Promise<void>, onNudge: () => void }}
 * props - The control handler and the nudge opener
 * @returns {Markup} The buttons
 */
export const Controls = ({ control, onNudge }) =>
  html`<${ActionButton} class="small" onClick=${() => control('start')}
      ><${Icon} name="play" />Start<//
    >
    <${ActionButton} class="small" onClick=${() => control('restart')}
      ><${Icon} name="refresh" />Restart<//
    >
    <${ActionButton} class="small danger" onClick=${() => control('stop')}
      ><${Icon} name="stop" />Stop<//
    >
    <button type="button" class="small primary" onClick=${onNudge}>
      <${Icon} name="bell" />Nudge
    </button>`;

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
    <${TextField}
      label="Message (optional)"
      value=${text}
      onInput=${setText}
      multiline=${true}
      rows=${3}
      hint="Typed into its session as a one-line wake-up. Empty sends the standard “check your inbox” nudge."
    />
    <${DialogActions} onCancel=${onClose} label="Nudge" />
  <//>`;
};
