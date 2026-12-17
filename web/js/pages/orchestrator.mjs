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
import { FleetCard, MAIN } from './orchestrator/fleet-card.mjs';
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
 * Starts, stops or restarts an orchestrator; stopping and restarting ask
 * first.
 *
 * @param {string} id - The orchestrator
 * @param {Control} action - What to do
 * @returns {Promise<boolean>} False when the user backed out
 */
const controlOrchestrator = async (id, action) => {
  const base = encodeURIComponent(id);
  if (action === 'start') {
    await api.post(`/orchestrators/${base}/start`, {});

    return true;
  }

  const ok = await confirmAction(
    action === 'stop' ? STOP_CONFIRMATION : RESTART_CONFIRMATION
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
 * Wakes an orchestrator with an optional message.
 *
 * @param {{ id: string, open: boolean, onClose: () => void }} props - The
 * orchestrator, whether the dialog is open, and its close handler
 * @returns {Markup} The dialog
 */
const NudgeDialog = ({ id, open, onClose }) => {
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

/**
 * The state and the provider form of the orchestrator shown.
 *
 * @param
 * {{ id: string, state: { data: any, error: Error | null, loading: boolean, reload: () => Promise<void> } }}
 * props - The orchestrator and its status
 * @returns {Markup} The two cards
 */
const Details = ({ id, state }) =>
  html`<div class="grid wide">
    <${StateCard} state=${state} />
    <${Card} title="Provider and model">
      <${SwitchForm} id=${id} status=${state.data} onSaved=${state.reload} />
    <//>
  </div>`;

/**
 * The start, restart, stop and nudge buttons of the orchestrator shown.
 *
 * @param
 * {{ id: string, control: (action: Control) => Promise<void>, onNudge: () => void }}
 * props - The orchestrator, the control handler and the nudge opener
 * @returns {Markup} The buttons
 */
const Controls = ({ id, control, onNudge }) =>
  html`<${ActionButton} onClick=${() => control('start')}
      ><${Icon} name="play" />Start ${id}<//
    >
    <${ActionButton} onClick=${() => control('restart')}
      ><${Icon} name="refresh" />Restart<//
    >
    <${ActionButton} class="danger" onClick=${() => control('stop')}
      ><${Icon} name="stop" />Stop<//
    >
    <button type="button" class="primary" onClick=${onNudge}>
      <${Icon} name="bell" />Nudge
    </button>`;

/**
 * The agents that coordinate the swarm: every orchestrator with its state and
 * usage, and the controls, model, board and pane of the one picked.
 *
 * @returns {Markup} The page
 */
export const OrchestratorPage = () => {
  const fleet = useResource(
    signal => api.get('/orchestrators', { signal }),
    [],
    {
      events: ['orchestrator.*', 'settings.changed'],
      intervalMs: STATUS_REFRESH_MS,
    }
  );
  const [selected, setSelected] = useState(MAIN);
  const [nudging, setNudging] = useState(false);
  const items = fleet.data?.orchestrators ?? [];
  const current = items.find((/** @type {any} */ item) => item.id === selected);
  const state = {
    data: current,
    error: fleet.error,
    loading: fleet.loading,
    reload: fleet.reload,
  };

  /** @param {Control} action - What to do */
  const control = async action => {
    const done = await controlOrchestrator(selected, action);
    if (!done) {
      return;
    }

    toast(`Orchestrator ${selected} ${CONTROL_PROGRESS[action]}.`, 'ok');
    await fleet.reload();
  };

  return html`<${PageHeader}
      title="Orchestrators"
      description="The agents that coordinate the swarm, each on its own account."
    >
      <${Controls}
        id=${selected}
        control=${control}
        onNudge=${() => setNudging(true)}
      />
    <//>
    <div class="stack">
      <${FleetCard}
        fleet=${fleet}
        selected=${selected}
        onSelect=${setSelected}
      />
      <${Details} id=${selected} state=${state} />
      <${BoardCard} />
      <${PaneSnapshot} id=${selected} attach=${current?.attach} />
    </div>
    <${NudgeDialog}
      id=${selected}
      open=${nudging}
      onClose=${() => setNudging(false)}
    />`;
};
