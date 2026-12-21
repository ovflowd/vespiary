import { useEffect } from 'preact/hooks';

import { CliCommands } from '../components/cli-commands.mjs';
import { Icon } from '../components/icons.mjs';
import { TabPanel, Tabs } from '../components/tabs.mjs';
import { PageHeader } from '../components/ui.mjs';
import { html } from '../lib/html.mjs';
import { navigate, location } from '../lib/router.mjs';
import { AccountsPanel } from './accounts.mjs';
import { GitPanel } from './git.mjs';
import { ModelsPanel } from './integrations/models.mjs';
import {
  attentionCounts,
  integrationTabs,
} from './integrations/navigation.mjs';
import { IntegrationsList } from './integrations/overview.mjs';
import { sectionPath, integrationView } from './integrations/sections.mjs';
import { Store, useInventory } from './integrations/store.mjs';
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

const savedView = 'vespiary.integrations.view';

/** @param {{section?:string}} props - Explicit view, or the last selection */
export const IntegrationsPage = ({ section }) => {
  const query = new URLSearchParams(location.value.query);
  const search = query.toString();
  const tab = integrationView(section, localStorage.getItem(savedView), query);
  const Panel = PANELS[tab];
  const { list, reports } = useInventory();
  const items = list.data?.integrations ?? [];
  const counts = attentionCounts(items, reports.data?.nodes ?? []);
  useEffect(() => {
    localStorage.setItem(savedView, tab);
    if (tab !== section) {
      navigate(sectionPath(tab) + (search ? `?${search}` : ''), {
        replace: true,
      });
    }
  }, [tab, section, search]);
  for (const key of new Set(query.keys())) {
    if (!['category', 'q', 'node'].includes(key)) {
      query.delete(key);
    }
  }
  /** @param {string} next - Selected destination */
  const select = next =>
    navigate(sectionPath(next) + (query.size ? `?${query}` : ''), {
      replace: true,
      keepFocus: true,
    });
  let content = Panel
    ? html`<${Panel} />`
    : html`<${IntegrationsList}
        list=${list}
        items=${items}
        showEmpty
        onConnect=${(/** @type {string} */ group) => navigate(`/integrations/marketplace?category=${group}`)}
      />`;
  if (tab === 'marketplace' || tab === 'installed') {
    content = html`<${Store}
      list=${list}
      reports=${reports}
      marketplace=${tab === 'marketplace'}
    />`;
  }
  // Models brings its own page header with its pull and browse actions.
  return html`${tab === 'models' ? null : html`<${IntegrationHeader} browse=${tab !== 'marketplace'} />`}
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
    <${TabPanel} id=${tab}>${content}<//>`;
};

/** @param {{browse:boolean}} props - Whether discovery is another tab */
function IntegrationHeader({ browse }) {
  return html`<${PageHeader}
    title="Integrations"
    description="Manage connections and local models or discover tools for your jobs."
  >
    <${CliCommands}
      commands=${['vespiary integrations ls', 'vespiary integrations kinds']}
    />
    ${
      browse
        ? html`<button
            type="button"
            class="primary"
            onClick=${() => navigate('/integrations/marketplace')}
          >
            <${Icon} name="plus" />Add integration
          </button>`
        : null
    }
  <//>`;
}
