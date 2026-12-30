import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { Icon } from '../../components/icons.mjs';
import { NudgeDialog } from '../../components/nudge-dialog.mjs';
import { Card } from '../../components/ui/card.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin, mayEverywhere } from '../../lib/rights.mjs';
import { toast } from '../../lib/toast.mjs';
import { BoardCard } from './board-card.mjs';
import {
  CONTROL_PROGRESS,
  controlOrchestrator,
  Controls,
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
 * An orchestrator's state, with start, restart, stop and nudge for who
 * operates every project.
 *
 * @param {{ item: any, fleet: Resource<any> }} props - Its status from GET
 * /orchestrators, and the page's GET /orchestrators
 * @returns {Markup} The card and its nudge dialog
 */
const ControlledState = ({ item, fleet }) => {
  const { id } = item;
  const [nudging, setNudging] = useState(false);
  const operates = mayEverywhere('operate');

  /** @param {Control} action - What to do */
  const control = async action => {
    const done = await controlOrchestrator(id, action);
    if (!done) {
      return;
    }

    toast(`Orchestrator ${id} ${CONTROL_PROGRESS[action]}.`, 'ok');
    await fleet.reload();
  };

  return html`<${StateCard}
      state=${stateOf(item, fleet)}
      actions=${
        operates &&
        html`<${Controls}
          control=${control}
          onNudge=${() => setNudging(true)}
        />`
      }
    />
    <${NudgeDialog}
      id=${id}
      open=${nudging}
      onClose=${() => setNudging(false)}
    />`;
};

/**
 * What anyone but an owner sees of one orchestrator: its state, its controls
 * where they operate, and its part of the board, without settings or its pane.
 *
 * @param
 * {{ item: any, fleet: Resource<any>, board: Resource<any> }}
 * props - Its status from GET /orchestrators, and the page's GET
 * /orchestrators and GET /board
 * @returns {Markup} The tab's content
 */
const ReadOnlyPanel = ({ item, fleet, board }) =>
  html`<div class="stack">
    <${ControlledState} item=${item} fleet=${fleet} />
    <${BoardCard} id=${item.id} board=${board} />
  </div>`;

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
      <${ControlledState} item=${item} fleet=${fleet} />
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
    <${PaneSnapshot} key=${id} id=${id} item=${item} />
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
