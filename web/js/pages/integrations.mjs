import { CliCommands } from '../components/cli-commands.mjs';
import { Icon } from '../components/icons.mjs';
import { TabPanel, Tabs } from '../components/tabs.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { html } from '../lib/html.mjs';
import { navigate } from '../lib/router.mjs';
import { AccountsPanel } from './accounts.mjs';
import { GitPanel } from './git.mjs';
import { ModelsPanel } from './integrations/models.mjs';
import {
  attentionCounts,
  integrationTabs,
} from './integrations/navigation.mjs';
import { Store, useInventory } from './integrations/store.mjs';
import { useIntegrationView } from './integrations/use-integration-view.mjs';
import { ChannelsPanel } from './messaging.mjs';
import { RemotesPanel } from './projects/remotes-panel.mjs';
import { RunnersPanel } from './runners.mjs';

/** @import { Markup } from '../types.d.ts' */

const PANELS = /** @type {Record<string,(props:{name?:string})=>Markup>} */ ({
  agents: AccountsPanel,
  models: ModelsPanel,
  git: GitPanel,
  files: RemotesPanel,
  runners: RunnersPanel,
  chat: ChannelsPanel,
});

/**
 * @param {{section?:string}} props - Explicit view, or the last selection
 * @returns {Markup} Integration navigation and the selected section
 */
export const IntegrationsPage = ({ section }) => {
  const { list, reports } = useInventory();
  const items = list.data?.integrations ?? [];
  const counts = attentionCounts(items, reports.data?.nodes ?? []);
  const { tab, select } = useIntegrationView(section);
  const Panel = PANELS[tab];

  const content = Panel
    ? html`<${Panel} />`
    : html`<${Store}
        list=${list}
        reports=${reports}
        marketplace=${tab === 'marketplace'}
      />`;
  return html`<${PageHeader}
      title="Integrations"
      description="Manage connections and local models or discover tools for your jobs."
    />
    <${Tabs}
      primary
      label="Integrations"
      value=${tab}
      tabs=${integrationTabs(counts, Boolean(list.error || reports.error))}
      onChange=${(/** @type {string} */ next) => {
        if (next !== tab) {
          select(next);
        }
      }}
    />
    <${TabPanel} id=${tab} class="stack">
      ${tab === 'installed' && html`<${InstalledActions} />`} ${content}
    <//>`;
};

/** Leads from installed tools to the Marketplace.
 * @returns {Markup} The installed-view shortcuts and CLI commands
 */
function InstalledActions() {
  return html`<div class="row end control-row" data-size="medium">
    <${CliCommands}
      commands=${['vespiary integrations ls', 'vespiary integrations kinds']}
    />
    <button
      type="button"
      class="primary"
      onClick=${() => navigate('/integrations/marketplace')}
    >
      <${Icon} name="plus" />Add integration
    </button>
  </div>`;
}
