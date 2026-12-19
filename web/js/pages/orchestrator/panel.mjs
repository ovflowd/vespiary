import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import { Icon } from '../../components/icons.mjs';
import { Card } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { toast } from '../../lib/toast.mjs';
import { BoardCard } from './board-card.mjs';
import {
  CONTROL_PROGRESS,
  controlOrchestrator,
  Controls,
  NudgeDialog,
  removeOrchestrator,
} from './controls.mjs';
import { MAIN, showTab } from './fleet.mjs';
import { PaneSnapshot } from './pane-snapshot.mjs';
import { StateCard } from './state-card.mjs';
import { SwitchForm } from './switch-form.mjs';

/** @import { Markup, Resource } from '../../types.d.ts' */
/** @import { Control } from './controls.mjs' */

/**
 * An orchestrator's status as the state card reads it. The page shows a
 * failed reload once, above the tabs, so it carries no error.
 *
 * @param {any} item - Its status from GET /orchestrators
 * @param {Resource<any>} fleet - The page's GET /orchestrators
 * @returns {Resource<any>} The card's resource
 */
const stateOf = (item, fleet) => ({
  data: item,
  error: null,
  loading: fleet.loading,
  reload: fleet.reload,
});

/**
 * What anyone but an owner sees of one orchestrator: its state and its part
 * of the board, without controls or its pane.
 *
 * @param
 * {{ item: any, fleet: Resource<any>, board: Resource<any> }}
 * props - Its status from GET /orchestrators, and the page's GET
 * /orchestrators and GET /board
 * @returns {Markup} The tab's content
 */
const ReadOnlyPanel = ({ item, fleet, board }) =>
  html`<div class="stack">
    <${StateCard} state=${stateOf(item, fleet)} />
    <${BoardCard} id=${item.id} board=${board} />
  </div>`;

/** @param {{item:any,reload:()=>Promise<void>}} props - Owner's recovery control */
const DoctorButton = ({ item, reload }) => {
  if (!item.enabled || item.stoppedManually || item.mode !== 'tmux') {
    return null;
  }
  const retry = Boolean(item.doctor?.paused);
  /** Run at most one remedy and refresh the card. */
  const run = async () => {
    try {
      const report = await api.post(
        `/orchestrators/${encodeURIComponent(item.id)}/doctor`,
        { retry }
      );
      toast(
        `Doctor found ${report.state}. ${report.action ? `${report.action} · ${report.lastAction?.outcome}` : 'No action due.'}`,
        report.lastAction?.outcome === 'failed' ? 'danger' : 'ok'
      );
      await reload();
    } catch (error) {
      toast(/** @type {Error} */ (error).message, 'danger');
    }
  };
  return html`<${ActionButton} class="small" onClick=${run}
    >${retry ? 'Retry recovery' : 'Run doctor'}<//
  >`;
};

/**
 * Everything about one orchestrator, for an owner: its state and controls,
 * its provider and model, its part of the board and its pane.
 *
 * @param
 * {{ item: any, fleet: Resource<any>, board: Resource<any> }}
 * props - Its status from GET /orchestrators, and the page's GET
 * /orchestrators and GET /board
 * @returns {Markup} The tab's content
 */
const OwnerPanel = ({ item, fleet, board }) => {
  const { id } = item;
  const [nudging, setNudging] = useState(false);
  const state = stateOf(item, fleet);

  /** @param {Control} action - What to do */
  const control = async action => {
    const done = await controlOrchestrator(id, action);
    if (!done) {
      return;
    }

    toast(`Orchestrator ${id} ${CONTROL_PROGRESS[action]}.`, 'ok');
    await fleet.reload();
  };

  /** Removes it, after asking, and leaves its tab for main's. */
  const remove = async () => {
    const removed = await removeOrchestrator(id);
    if (!removed) {
      return;
    }

    showTab(MAIN);
    await fleet.reload();
  };

  return html`<div class="stack">
    <div class="grid pair">
      <${StateCard}
        state=${state}
        actions=${html`<${Controls}
            control=${control}
            onNudge=${() => setNudging(true)}
          /><${DoctorButton} item=${item} reload=${fleet.reload} />`}
      />
      <${Card}
        title="Provider and model"
        actions=${
          id === MAIN
            ? null
            : html`<${ActionButton} class="small danger" onClick=${remove}
                ><${Icon} name="trash" />Remove<//
              >`
        }
      >
        <${SwitchForm} id=${id} status=${item} onSaved=${fleet.reload} />
      <//>
    </div>
    <${BoardCard} id=${id} board=${board} />
    <${PaneSnapshot} key=${id} id=${id} attach=${item.attach} />
    <${NudgeDialog}
      id=${id}
      open=${nudging}
      onClose=${() => setNudging(false)}
    />
  </div>`;
};

/**
 * One orchestrator's tab: all of it for an owner, its state and board for
 * anyone else.
 *
 * @param
 * {{ item: any, fleet: Resource<any>, board: Resource<any> }}
 * props - Its status from GET /orchestrators, and the page's GET
 * /orchestrators and GET /board
 * @returns {Markup} The tab's content
 */
export const OrchestratorPanel = props =>
  isAdmin()
    ? html`<${OwnerPanel} ...${props} />`
    : html`<${ReadOnlyPanel} ...${props} />`;
