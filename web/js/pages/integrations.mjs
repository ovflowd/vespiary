import { CliCommands } from '../components/cli-commands.mjs';
import { Icon } from '../components/icons.mjs';
import { TabPanel, Tabs } from '../components/tabs.mjs';
import { PageHeader } from '../components/ui.mjs';
import { html } from '../lib/html.mjs';
import { navigate, location } from '../lib/router.mjs';
import { AccountsPanel } from './accounts.mjs';
import { GitPanel } from './git.mjs';
import { ModelsPanel } from './integrations/models.mjs';
import { SECTIONS, sectionPath } from './integrations/sections.mjs';
import { Store } from './integrations/store.mjs';
import { ChannelsPanel } from './messaging.mjs';
import { RemotesPanel } from './projects/remotes-panel.mjs';
import { RunnersPanel } from './runners.mjs';

/** @import { Markup } from '../types.d.ts' */

const PANELS =
  /** @type {Record<string,(props:{marketplace?:boolean,name?:string})=>Markup>} */ ({
    all: Store,
    marketplace: Store,
    agents: AccountsPanel,
    models: ModelsPanel,
    git: GitPanel,
    files: RemotesPanel,
    runners: RunnersPanel,
    chat: ChannelsPanel,
  });

/**
 * Every connection to something outside in one place: provider accounts and
 * local models, git hosts, file remotes, runner pools of every kind and chat
 * channels, each section with its group's own forms and sign-ins.
 *
 * @param {{ section?: string }} props - The section, `all` when unset
 * @returns {Markup} The page
 */
export const IntegrationsPage = ({ section = 'all' }) => {
  const current = Object.hasOwn(PANELS, section) ? section : 'all';
  const Panel = PANELS[current] ?? Store;

  if (current === 'models') {
    return html`<${ModelsPanel} />`;
  }
  const tab = current === 'marketplace' ? current : 'all';
  const query = new URLSearchParams(location.value.query);
  for (const key of new Set(query.keys())) {
    if (!['category', 'q', 'node'].includes(key)) {
      query.delete(key);
    }
  }
  return html`<${PageHeader}
      title="Integrations"
      description="Manage connections and local models or discover tools for your jobs."
    >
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
    <//>
    <${Tabs}
      label="Integrations"
      value=${tab}
      tabs=${SECTIONS.filter(item => ['all', 'marketplace'].includes(item.id))}
      onChange=${(/** @type {string} */ next) => navigate(sectionPath(next) + (query.size ? `?${query}` : ''))}
    />
    <${TabPanel} id=${tab}>
      ${current !== tab ? html`<a href="#/integrations">← Installed</a>` : null}
      <${Panel} marketplace=${tab === 'marketplace'} />
    <//> `;
};
