import { useState } from 'preact/hooks';

import { CliCommands } from '../components/cli-commands.mjs';
import { Icon } from '../components/icons.mjs';
import { TabPanel, Tabs } from '../components/tabs.mjs';
import { PageHeader } from '../components/ui.mjs';
import { html } from '../lib/html.mjs';
import { navigate } from '../lib/router.mjs';
import { AccountsPanel } from './accounts.mjs';
import { GitPanel } from './git.mjs';
import { CatalogPanel } from './integrations/catalog.mjs';
import { ModelsPanel } from './integrations/models.mjs';
import { IntegrationsList } from './integrations/overview.mjs';
import { AddIntegration } from './integrations/picker.mjs';
import { SECTIONS, sectionPath } from './integrations/sections.mjs';
import { ChannelsPanel } from './messaging.mjs';
import { RemotesPanel } from './projects/remotes-panel.mjs';
import { RunnersPanel } from './runners.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * @typedef {{ onConnect: (group: string) => void }} PanelProps
 * What opens Add integration at a group's kinds, for an empty group's box
 */

/**
 * Every integration, by group.
 *
 * @param {PanelProps} props - What an empty group's Connect opens
 * @returns {Markup} The panel
 */
const AllPanel = ({ onConnect }) =>
  html`<${IntegrationsList} onConnect=${onConnect} />`;

/** Each section's panel: the group's own management, as its page had it. */
const PANELS = /** @type {Record<string, (props: PanelProps) => Markup>} */ ({
  all: AllPanel,
  agents: AccountsPanel,
  models: ModelsPanel,
  marketplace: CatalogPanel,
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
  // False when closed, true for every kind, or the group whose kinds it
  // opens at.
  const [adding, setAdding] = useState(/** @type {boolean | string} */ (false));
  // Bumped when the add dialog closes: the panel mounts again and reloads,
  // since adding an account raises no live event.
  const [version, setVersion] = useState(0);
  const Panel = PANELS[current] ?? AllPanel;

  return html`<${PageHeader}
      title="Integrations"
      description="Agent providers, git hosts, file remotes, runners and chat channels Vespiary connects to, and the credential it uses for each."
    >
      <${CliCommands}
        commands=${['vespiary integrations ls', 'vespiary integrations kinds']}
      />
      <button type="button" class="primary" onClick=${() => setAdding(true)}>
        <${Icon} name="plus" />Add integration
      </button>
    <//>
    <${Tabs}
      label="Integrations"
      value=${current}
      tabs=${SECTIONS}
      onChange=${(/** @type {string} */ next) => navigate(sectionPath(next))}
    />
    <${TabPanel} id=${current}
      ><${Panel} key=${version} onConnect=${setAdding}
    /><//>
    <${AddIntegration}
      open=${adding !== false}
      group=${typeof adding === 'string' ? adding : null}
      onClose=${(/** @type {boolean} */ changed) => {
        setAdding(false);
        if (changed) {
          setVersion(version + 1);
        }
      }}
    />`;
};
