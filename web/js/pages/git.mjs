import { TabPanel, Tabs } from '../components/tabs.mjs';
import { ErrorNotice } from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { location, setQuery } from '../lib/router.mjs';
import { AccountsPanel } from './git/accounts-panel.mjs';
import { ChecksPanel } from './git/checks-panel.mjs';
import { ProfilesPanel } from './git/profiles-panel.mjs';
import { ProjectsPanel } from './git/projects-panel.mjs';

/** @import { Markup } from '../types.d.ts' */

const TABS = [
  { id: 'accounts', label: 'Accounts' },
  { id: 'profiles', label: 'Profiles' },
  { id: 'projects', label: 'Repositories' },
  { id: 'checks', label: 'Checks' },
];

/** The panel of each tab. */
const PANELS = /** @type {Record<string, (props: any) => Markup>} */ ({
  accounts: AccountsPanel,
  profiles: ProfilesPanel,
  projects: ProjectsPanel,
  checks: ChecksPanel,
});

/**
 * How agents reach git hosts and who their commits are from: accounts,
 * commit profiles, and which repository uses which. The Git section of the
 * Integrations page; its own tabs keep `?tab=` as the old Git page did.
 *
 * @returns {Markup} The panel
 */
export const GitPanel = () => {
  const git = useResource(signal => api.get('/git', { signal }), [], {
    events: ['git.updated'],
  });
  const requested = location.value.query.get('tab') ?? 'accounts';
  const tab = Object.hasOwn(PANELS, requested) ? requested : 'accounts';
  const Panel = PANELS[tab] ?? AccountsPanel;

  return html`<div class="stack">
    <p class="muted">
      How agents reach your git hosts and who their commits are from. Tokens and
      keys stay in the daemon: jobs get short-lived tokens and signatures, never
      the secrets.
    </p>
    <${ErrorNotice} error=${git.error} retry=${git.reload} />
    <${Tabs}
      label="Git"
      value=${tab}
      tabs=${TABS}
      onChange=${(/** @type {string} */ next) => setQuery({ tab: next === 'accounts' ? null : next })}
    />
    <${TabPanel} id=${tab}
      ><${Panel} data=${git.data} loading=${git.loading} reload=${git.reload}
    /><//>
  </div>`;
};
