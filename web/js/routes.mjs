import { useEffect } from 'preact/hooks';

import { NoAccess } from './components/no-access.mjs';
import { SkeletonCard } from './components/skeleton.mjs';
import { Empty } from './components/ui/empty.mjs';
import { PageHeader } from './components/ui/page-header.mjs';
import { html } from './lib/html.mjs';
import { pageRefusal, wizardOpen } from './lib/rights.mjs';
import { href, location, match, navigate } from './lib/router.mjs';
import { authState } from './lib/session.mjs';
import { AlertsPage } from './pages/alerts.mjs';
import { ApprovalsPage } from './pages/approvals.mjs';
import { ConfirmPage } from './pages/confirm.mjs';
import { FollowupsPage } from './pages/followups.mjs';
import { IntegrationsPage } from './pages/integrations.mjs';
import { CatalogPanel } from './pages/integrations/catalog.mjs';
import { IntegrationPage } from './pages/integrations/instance.mjs';
import { ModelsPanel } from './pages/integrations/models.mjs';
import { IntegrationCatalogue } from './pages/integrations/picker.mjs';
import { JobPage } from './pages/job.mjs';
import { LogsPage } from './pages/logs.mjs';
import { MarkdownHelpPage } from './pages/markdown-help.mjs';
import { MemoryPage } from './pages/memory.mjs';
import { MessagingPage } from './pages/messaging.mjs';
import { NodesPage } from './pages/nodes.mjs';
import { OrchestratorPage } from './pages/orchestrator.mjs';
import { OverviewPage } from './pages/overview.mjs';
import { ReviewLoopsPage } from './pages/overview/reviews.mjs';
import { PrimaryPage } from './pages/primary.mjs';
import { ProfilePage } from './pages/profile.mjs';
import { ProjectsPage } from './pages/projects.mjs';
import { ProjectRulesPage } from './pages/projects/rules.mjs';
import { QueuePage } from './pages/queue.mjs';
import { ReferenceProfile } from './pages/reference-profile.mjs';
import { RequestsPage } from './pages/requests.mjs';
import { SettingsPage } from './pages/settings.mjs';
import { SetupPage } from './pages/setup.mjs';
import { SystemPage } from './pages/system.mjs';
import { TasksPage } from './pages/tasks.mjs';
import { TunnelPage } from './pages/tunnel.mjs';
import { UpdatesPage } from './pages/updates.mjs';
import { UsagePage } from './pages/usage.mjs';

/** @import { Markup } from './types.d.ts' */

/**
 * Sends a page that moved to where it is now, keeping the query, so `?tab=`
 * of the old Git page still picks the tab.
 *
 * @param {{ to: string }} props - The path it moved to
 * @returns {Markup} A loading state until the hash changes
 */
const Redirect = ({ to }) => {
  const search = location.value.query.toString();
  const target = search ? `${to}?${search}` : to;

  useEffect(() => {
    navigate(target, { replace: true });
  }, [target]);

  return html`<${SkeletonCard} />`;
};

/**
 * Pattern, title and page of each route, first match wins.
 *
 * @type {[string, string, (params: Record<string, string>) => Markup][]}
 */
const ROUTES = [
  ['/', 'Overview', () => html`<${OverviewPage} />`],
  ['/queue', 'Queue', () => html`<${QueuePage} />`],
  ['/tasks', 'Tasks', () => html`<${TasksPage} />`],
  ['/jobs/:id', 'Job', params => html`<${JobPage} id=${params.id} />`],
  ['/orchestrator', 'Orchestrator', () => html`<${OrchestratorPage} />`],
  [
    '/orchestrator/:id',
    'Orchestrator',
    params => html`<${OrchestratorPage} id=${params.id} />`,
  ],
  ['/help/markdown', 'Markdown guide', () => html`<${MarkdownHelpPage} />`],
  ['/memory', 'Memory', () => html`<${MemoryPage} />`],
  ['/followups', 'Follow-ups', () => html`<${FollowupsPage} />`],
  ['/review-loops', 'Review loops', () => html`<${ReviewLoopsPage} />`],
  [
    '/followups/:id',
    'Follow-up',
    params => html`<${FollowupsPage} id=${params.id} />`,
  ],
  ['/requests', 'Requests', () => html`<${RequestsPage} />`],
  [
    '/requests/:id',
    'Requests',
    params => html`<${RequestsPage} id=${params.id} />`,
  ],
  ['/approvals', 'Approvals', () => html`<${ApprovalsPage} />`],
  ['/usage', 'Usage', () => html`<${UsagePage} />`],
  ['/alerts', 'Alerts', () => html`<${AlertsPage} />`],
  ['/logs', 'Logs', () => html`<${LogsPage} />`],
  ['/nodes', 'Nodes', () => html`<${NodesPage} />`],
  ['/tunnel', 'Tunnel', () => html`<${TunnelPage} />`],
  ['/primary', 'Primary', () => html`<${PrimaryPage} />`],
  ['/updates', 'Updates', () => html`<${UpdatesPage} />`],
  ['/projects', 'Projects', () => html`<${ProjectsPage} />`],
  [
    '/projects/:id/rules',
    'Project rules',
    params => html`<${ProjectRulesPage} id=${params.id} />`,
  ],
  [
    '/integrations/marketplace/:id',
    'Marketplace',
    params => html`<${CatalogPanel} id=${params.id} />`,
  ],
  ['/integrations', 'Integrations', () => html`<${IntegrationsPage} />`],
  [
    '/integrations/catalogue/:id',
    'Integration',
    params => html`<${IntegrationCatalogue} id=${params.id} />`,
  ],
  [
    '/integrations/models/:name',
    'Model',
    params =>
      html`<${PageHeader} title="Model" /><${ModelsPanel}
          name=${params.name}
        />`,
  ],
  [
    '/integrations/git/checks',
    'Integrations',
    () => html`<${IntegrationsPage} section="git" />`,
  ],
  // The local model runtimes have settings but no record of their own.
  [
    '/integrations/agents/ollama',
    'Settings',
    () => html`<${Redirect} to="/settings/providers/ollama" />`,
  ],
  [
    '/integrations/agents/mlx',
    'Settings',
    () => html`<${Redirect} to="/settings/providers/mlx" />`,
  ],
  [
    '/integrations/:section/:ref',
    'Integration',
    params =>
      html`<${IntegrationPage} section=${params.section} id=${params.ref} />`,
  ],
  [
    '/integrations/:section',
    'Integrations',
    params => html`<${IntegrationsPage} section=${params.section} />`,
  ],
  // Pages that moved into Integrations: old links and bookmarks still work.
  [
    '/accounts',
    'Integrations',
    () => html`<${Redirect} to="/integrations/agents" />`,
  ],
  ['/git', 'Integrations', () => html`<${Redirect} to="/integrations/git" />`],
  [
    '/runners',
    'Integrations',
    () => html`<${Redirect} to="/integrations/runners" />`,
  ],
  [
    '/runners/:rest',
    'Integrations',
    () => html`<${Redirect} to="/integrations/runners" />`,
  ],
  ['/profile', 'Profile', () => html`<${ProfilePage} />`],
  [
    '/profile/notifications',
    'Notifications',
    () => html`<${ProfilePage} notifications />`,
  ],
  ['/profile/sessions', 'Sessions', () => html`<${ProfilePage} sessions />`],
  ['/profile/tokens', 'API tokens', () => html`<${ProfilePage} tokens />`],
  ['/profile/git', 'Git', () => html`<${ProfilePage} git />`],
  [
    '/profile/:id',
    'Profile',
    params => html`<${ReferenceProfile} id=${params.id} />`,
  ],
  ['/people', 'People', () => html`<${MessagingPage} />`],
  ['/messaging', 'People', () => html`<${Redirect} to="/people" />`],
  ['/settings', 'Settings', () => html`<${SettingsPage} />`],
  [
    '/settings/:section',
    'Settings',
    params => html`<${SettingsPage} section=${params.section} />`,
  ],
  [
    '/settings/:section/:tab',
    'Settings',
    params =>
      html`<${SettingsPage} section=${params.section} tab=${params.tab} />`,
  ],
  ['/system', 'System', () => html`<${SystemPage} />`],
  // What the System page was called: old links and bookmarks still work.
  ['/security', 'System', () => html`<${Redirect} to="/system" />`],
  // Where the consent page of MCP clients sends somebody to use the passkey.
  ['/confirm', 'Confirm', () => html`<${ConfirmPage} />`],
  ['/setup', 'Setup', () => html`<${SetupPage} />`],
  [
    '/setup/:step',
    'Setup',
    params => html`<${SetupPage} step=${params.step} />`,
  ],
];

/**
 * The page for a path, or why the signed-in person may not open it.
 *
 * @param {string} path - The hash path, e.g. `/jobs/abc`
 * @returns {{ title: string, view: Markup }} The page and its title
 */
export const resolve = path => {
  for (const [pattern, title, page] of ROUTES) {
    if (pattern.startsWith('/setup') && !wizardOpen()) {
      continue;
    }
    const params = match(pattern, path);
    const refused = params ? pageRefusal(path) : null;
    if (refused) {
      const person = authState.value?.user?.person?.name ?? null;

      return {
        title,
        view: html`<${NoAccess}
          title=${title}
          person=${person}
          reason=${refused}
        />`,
      };
    }

    if (params) {
      return { title, view: page(params) };
    }
  }

  return {
    title: 'Not found',
    view: html`<${PageHeader} title="Not found" />
      <${Empty} title="This page does not exist"
        ><p><a href=${href('/')}>Back to the overview</a></p><//
      >`,
  };
};
