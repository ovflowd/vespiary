import { useState } from 'preact/hooks';

import { SkeletonCard } from '../components/skeleton.mjs';
import { TabPanel } from '../components/tabs.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { AddDialog } from './orchestrator/add-dialog.mjs';
import {
  FleetTabs,
  MAIN,
  MissingNotice,
  openTab,
  RoutingNote,
  showTab,
} from './orchestrator/fleet.mjs';
import { OrchestratorPanel } from './orchestrator/panel.mjs';

/** @import { Markup } from '../types.d.ts' */

/** How often the status reloads besides live events. */
const STATUS_REFRESH_MS = 15_000;

/**
 * The agents that coordinate the swarm, one tab each: its state, usage and
 * controls, its model, its part of the board and its pane.
 *
 * @param {{ id?: string }} props - The orchestrator whose tab is open, `main`
 * when unset
 * @returns {Markup} The page
 */
export const OrchestratorPage = ({ id = MAIN }) => {
  const fleet = useResource(
    signal => api.get('/orchestrators', { signal }),
    [],
    {
      events: ['orchestrator.*', 'settings.changed'],
      intervalMs: STATUS_REFRESH_MS,
    }
  );
  // One board for every tab: each shows its own section of it.
  const board = useResource(signal => api.get('/board', { signal }), [], {
    events: ['board.updated'],
  });
  const [adding, setAdding] = useState(false);
  /** @type {any[]} */
  const items = fleet.data?.orchestrators ?? [];
  const current = openTab(items, id);

  /** @param {string} added - The orchestrator just added */
  const onAdded = async added => {
    await fleet.reload();
    showTab(added);
  };

  /** @type {Markup} */
  let body = null;
  if (current) {
    body = html`<${FleetTabs}
        items=${items}
        selected=${current.id}
        onSelect=${showTab}
        onAdd=${isAdmin() ? () => setAdding(true) : null}
      />
      <${RoutingNote} routing=${fleet.data?.routing} count=${items.length} />
      ${current.id === id ? null : html`<${MissingNotice} id=${id} shown=${current.id} />`}
      <${TabPanel} id=${current.id}>
        <${OrchestratorPanel}
          key=${current.id}
          item=${current}
          fleet=${fleet}
          board=${board}
        />
      <//>`;
  } else if (fleet.loading) {
    body = html`<${SkeletonCard}
      grid="grid pair"
      count=${2}
      label="Loading orchestrators"
    />`;
  }

  return html`<${PageHeader}
      title="Orchestrators"
      description="The agents that coordinate the swarm, each on its own account."
    />
    <${ErrorNotice}
      error=${fleet.error}
      retry=${fleet.reload}
      title="The orchestrator module did not answer"
    />
    ${body}
    <${AddDialog}
      open=${adding}
      onClose=${() => setAdding(false)}
      onAdded=${onAdded}
    />`;
};
