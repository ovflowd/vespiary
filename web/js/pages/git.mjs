import { useEffect } from 'preact/hooks';

import { CliCommands } from '../components/cli-commands.mjs';
import { TabPanel, Tabs } from '../components/tabs.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { SectionHeader } from '../components/ui/section-header.mjs';
import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { revealNextFrame } from '../lib/page-focus.mjs';
import { location, navigate, setQuery } from '../lib/router.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { AccountsPanel } from './git/accounts-panel.mjs';
import { ChecksPanel } from './git/checks-panel.mjs';
import { useGitOAuthReturn } from './git/oauth-return.mjs';
import { ProfilesPanel } from './git/profiles-panel.mjs';
import { ProjectsPanel } from './git/projects-panel.mjs';
import { SignerPanel } from './git/signer-panel.mjs';

/** @import { Markup } from '../types.d.ts' */

/** The tabs of the Git section, each at `?tab=<id>`. */
export const TABS = [
  { id: 'accounts', label: 'Accounts' },
  { id: 'profiles', label: 'Profiles' },
  { id: 'signing', label: 'Commit signing' },
  { id: 'projects', label: 'Repositories' },
];

/** The CLI's way to do what each tab does. */
const COMMANDS = /** @type {Record<string, string[]>} */ ({
  accounts: ['vespiary git accounts add work --host github.com --from-gh'],
  profiles: [
    "vespiary git profiles add bot --user-name 'Bot' --email bot@example.com --signing ssh --default",
  ],
  signing: ['vespiary signer status'],
  projects: [
    'vespiary git map ls',
    'vespiary git map set web --account work --profile bot',
  ],
});

/** The panel of each tab. */
const PANELS = /** @type {Record<string, (props: any) => Markup>} */ ({
  accounts: AccountsPanel,
  profiles: ProfilesPanel,
  signing: SignerPanel,
  projects: ProjectsPanel,
});

/**
 * How agents reach git hosts and who their commits are from: accounts,
 * commit profiles, the commit signer, and which repository uses which. The
 * Git section of the Integrations page; its own tabs keep `?tab=` as the old
 * Git page did.
 *
 * @returns {Markup} The panel
 */
export const GitPanel = () => {
  const git = useResource(signal => api.get('/git', { signal }), [], {
    events: ['git.updated', 'changed.project'],
  });
  useGitOAuthReturn(git.reload);
  const { path, query } = location.value;
  const requested = query.get('tab') ?? 'accounts';
  const tab = Object.hasOwn(PANELS, requested) ? requested : 'accounts';
  const row = query.get('row');
  useEffect(() => {
    if (path === '/integrations/git/checks' || requested === 'checks') {
      navigate('/integrations/git', { replace: true, keepFocus: true });
      revealNextFrame(() => document.getElementById('git-checks'));
    } else if (row && !git.loading) {
      const target = document.getElementById(`git-${tab}-${row}`);
      target?.focus();
      target?.scrollIntoView({ block: 'center' });
      setQuery({ row: null });
    }
  }, [path, requested, row, tab, git.loading]);

  const Panel = PANELS[tab] ?? AccountsPanel;

  return html`<div class="stack">
    <${SectionHeader}
      description="The daemon uses these to access repositories and to sign the commits of jobs."
    >
      <${CliCommands}
        commands=${['vespiary git doctor', ...(COMMANDS[tab] ?? [])]}
      />
    <//>
    <${ErrorNotice} error=${git.error} retry=${git.reload} />
    <${ChecksPanel} data=${git.data} reload=${git.reload} />
    <${Tabs}
      label="Git"
      value=${tab}
      tabs=${TABS}
      onChange=${(/** @type {string} */ next) => setQuery({ row: null, tab: next === 'accounts' ? null : next })}
    />
    <${TabPanel} id=${tab}
      ><${Panel} data=${git.data} loading=${git.loading} reload=${git.reload}
    /><//>
  </div>`;
};
