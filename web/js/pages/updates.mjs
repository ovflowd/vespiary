import {
  Card,
  CliHint,
  Empty,
  ErrorNotice,
  Loaded,
  PageHeader,
} from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { NodeUpdates } from './updates/node-updates.mjs';

/** @import { Markup } from '../types.d.ts' */

/** How often the page reloads, to follow a pending update. */
const REFRESH_MS = 5000;

/**
 * Versions of the agent CLIs, the system tools and Vespiary on every node,
 * against the latest releases, with the updates Vespiary can apply and the
 * commands for the rest.
 *
 * @returns {Markup} The page
 */
export const UpdatesPage = () => {
  const updates = useResource(signal => api.get('/updates', { signal }), [], {
    events: ['node.*'],
    intervalMs: REFRESH_MS,
  });
  /** @type {any[]} */
  const nodes = updates.data?.nodes ?? [];

  return html`<${PageHeader}
      title="Updates"
      description="Installed and latest versions on each node. Vespiary updates the agent CLIs it can write to itself; for system packages and Vespiary, which need root or a restart, it shows the command to run."
    />
    <${ErrorNotice} error=${updates.error} retry=${updates.reload} />
    <${Loaded}
      loading=${updates.loading}
      empty=${nodes.length === 0}
      fallback=${html`<${Card}><${Empty} title="No nodes registered" /><//>`}
    >
      ${nodes.map(
        node =>
          html`<${NodeUpdates}
            key=${node.id}
            node=${node}
            reload=${updates.reload}
          />`
      )}
    <//>
    <${CliHint} cli="vespiary updates ls" />`;
};
