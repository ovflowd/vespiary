import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import { Icon } from '../../components/icons.mjs';
import { Card } from '../../components/ui.mjs';
import { html } from '../../lib/html.mjs';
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
 * Everything about one orchestrator: its state and controls, its provider
 * and model, its part of the board and its pane.
 *
 * @param
 * {{ item: any, fleet: Resource<any>, board: Resource<any> }}
 * props - Its status from GET /orchestrators, and the page's GET
 * /orchestrators and GET /board
 * @returns {Markup} The tab's content
 */
export const OrchestratorPanel = ({ item, fleet, board }) => {
  const { id } = item;
  const [nudging, setNudging] = useState(false);
  // The page shows a failed reload once, above the tabs.
  const state = {
    data: item,
    error: null,
    loading: fleet.loading,
    reload: fleet.reload,
  };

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
    <div class="grid wide">
      <${StateCard}
        state=${state}
        actions=${html`<${Controls}
          control=${control}
          onNudge=${() => setNudging(true)}
        />`}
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
    <${PaneSnapshot} id=${id} attach=${item.attach} />
    <${NudgeDialog}
      id=${id}
      open=${nudging}
      onClose=${() => setNudging(false)}
    />
  </div>`;
};
