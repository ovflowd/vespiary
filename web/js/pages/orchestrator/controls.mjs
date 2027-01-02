import { ActionButton } from '../../components/buttons/action-button.mjs';
import { confirmAction } from '../../components/dialog.mjs';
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
          confirmLabel: 'Stop',
          danger: true,
        }
      : {
          title: `Interrupt this turn and restart orchestrator ${id}?`,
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
    title: `Remove orchestrator ${id} and revoke its token?`,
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
