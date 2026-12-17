import { useState } from 'preact/hooks';

import { ActionButton } from '../components/buttons.mjs';
import { confirmAction, DialogActions, Modal } from '../components/dialog.mjs';
import { TextField } from '../components/fields.mjs';
import { Icon } from '../components/icons.mjs';
import { Markdown } from '../components/markdown.mjs';
import {
  Card,
  ErrorNotice,
  Loading,
  PageHeader,
  Time,
} from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { toast } from '../lib/toast.mjs';
import { PaneSnapshot } from './orchestrator/pane-snapshot.mjs';
import { StateCard } from './orchestrator/state-card.mjs';
import { SwitchForm } from './orchestrator/switch-form.mjs';

/** @import { Markup } from '../types.d.ts' */

/** @typedef {'start' | 'stop' | 'restart'} Control */

/** How often the status reloads besides live events. */
const STATUS_REFRESH_MS = 15_000;

/** What the toast says while each control runs. */
const CONTROL_PROGRESS = {
  start: 'starting',
  stop: 'stopping',
  restart: 'restarting',
};

const STOP_CONFIRMATION = {
  title: 'Stop the orchestrator?',
  body: 'Queued jobs keep running on the swarm, but nobody coordinates them until it starts again.',
  confirmLabel: 'Stop',
  danger: true,
};

const RESTART_CONFIRMATION = {
  title: 'Restart the orchestrator?',
  body: 'Its current turn is interrupted; it resumes from the board, open requests and the queue.',
  confirmLabel: 'Restart',
  danger: false,
};

/**
 * Starts, stops or restarts the orchestrator; stopping and restarting ask
 * first.
 *
 * @param {Control} action - What to do
 * @returns {Promise<boolean>} False when the user backed out
 */
const controlOrchestrator = async action => {
  if (action === 'start') {
    await api.post('/orchestrator/start', {});

    return true;
  }

  const ok = await confirmAction(
    action === 'stop' ? STOP_CONFIRMATION : RESTART_CONFIRMATION
  );
  if (!ok) {
    return false;
  }

  if (action === 'stop') {
    await api.post('/orchestrator/stop', {});
  } else {
    await api.post('/orchestrator/restart', {});
  }

  return true;
};

/**
 * The orchestrator's status board, as it published it.
 *
 * @returns {Markup} The card
 */
const BoardCard = () => {
  const board = useResource(signal => api.get('/board', { signal }), [], {
    events: ['board.updated'],
  });
  const data = board.data;
  /** @type {Markup} */
  let body = html`<${Loading} />`;
  if (data?.text) {
    body = html`<${Markdown} text=${data.text} />`;
  } else if (data) {
    body = html`<p class="muted">
      The orchestrator has not published a status yet.
    </p>`;
  }

  return html`<${Card}
    title="Board"
    actions=${data?.updatedAt ? html`<span class="muted small">by ${data.updatedBy} · <${Time} at=${data.updatedAt} /></span>` : null}
  >
    <${ErrorNotice} error=${board.error} retry=${board.reload} />
    ${body}
  <//>`;
};

/**
 * Wakes the orchestrator with an optional message.
 *
 * @param {{ open: boolean, onClose: () => void }} props - Whether the dialog is
 * open, and its close handler
 * @returns {Markup} The dialog
 */
const NudgeDialog = ({ open, onClose }) => {
  const [text, setText] = useState('');
  /** Sends the nudge. */
  const send = async () => {
    try {
      const message = text.trim();
      await api.post('/orchestrator/nudge', message ? { text: message } : {});
      toast('Nudged.', 'ok');
      onClose();
      setText('');
    } catch (error) {
      toast(/** @type {Error} */ (error).message, 'danger');
    }
  };

  return html`<${Modal}
    open=${open}
    title="Nudge the orchestrator"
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

/**
 * The agent that coordinates the swarm: controls, state, model, board and pane.
 *
 * @returns {Markup} The page
 */
export const OrchestratorPage = () => {
  const state = useResource(
    signal => api.get('/orchestrator/status', { signal }),
    [],
    {
      events: ['orchestrator.*', 'settings.changed'],
      intervalMs: STATUS_REFRESH_MS,
    }
  );
  const [nudging, setNudging] = useState(false);

  /** @param {Control} action - What to do */
  const control = async action => {
    const done = await controlOrchestrator(action);
    if (!done) {
      return;
    }

    toast(`Orchestrator ${CONTROL_PROGRESS[action]}.`, 'ok');
    await state.reload();
  };

  return html`<${PageHeader}
      title="Orchestrator"
      description="The agent that coordinates the swarm."
    >
      <${ActionButton} onClick=${() => control('start')}
        ><${Icon} name="play" />Start<//
      >
      <${ActionButton} onClick=${() => control('restart')}
        ><${Icon} name="refresh" />Restart<//
      >
      <${ActionButton} class="danger" onClick=${() => control('stop')}
        ><${Icon} name="stop" />Stop<//
      >
      <button type="button" class="primary" onClick=${() => setNudging(true)}>
        <${Icon} name="bell" />Nudge
      </button>
    <//>
    <div class="stack">
      <div class="grid wide">
        <${StateCard} state=${state} />
        <${Card} title="Provider and model">
          <${SwitchForm} onSaved=${state.reload} />
        <//>
      </div>
      <${BoardCard} />
      <${PaneSnapshot} attach=${state.data?.attach} />
    </div>
    <${NudgeDialog} open=${nudging} onClose=${() => setNudging(false)} />`;
};
