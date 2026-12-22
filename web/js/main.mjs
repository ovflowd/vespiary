import { useEffect } from 'preact/hooks';

import { ConfirmHost } from './components/dialog.mjs';
import { DraftProvider, DraftTitle } from './components/draft-status.mjs';
import { Shell } from './components/layout.mjs';
import { NoAccess } from './components/no-access.mjs';
import { UpgradeNotes } from './components/release-history.mjs';
import { SkeletonCard } from './components/skeleton.mjs';
import { TermsHost } from './components/terms.mjs';
import { Toasts } from './components/toasts.mjs';
import { Empty, PageHeader } from './components/ui.mjs';
import { onUnauthenticated } from './lib/api.mjs';
import { DraftScope } from './lib/draft-scope.mjs';
import { html, render } from './lib/html.mjs';
import { connectLive, disconnectLive } from './lib/live.mjs';
import { MergeContext, useMergeResource } from './lib/queue-resource.mjs';
import { pageRefusal, wizardOpen } from './lib/rights.mjs';
import { href, location, match, navigate } from './lib/router.mjs';
import { authError, authState, refreshAuth } from './lib/session.mjs';
import { stopStatus, trackStatus } from './lib/status.mjs';
import { TunnelContext, useTunnel } from './lib/tunnel.mjs';
import { AlertsPage } from './pages/alerts.mjs';
import { ApprovalsPage } from './pages/approvals.mjs';
import { InvitePage, LoginPage, UnreachablePage } from './pages/auth.mjs';
import { FollowupsPage } from './pages/followups.mjs';
import { IntegrationsPage } from './pages/integrations.mjs';
import { CatalogPanel } from './pages/integrations/catalog.mjs';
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
import { ProfilePage } from './pages/profile.mjs';
import { ProjectsPage } from './pages/projects.mjs';
import { QueuePage } from './pages/queue.mjs';
import { ReferenceProfile } from './pages/reference-profile.mjs';
import { RequestsPage } from './pages/requests.mjs';
import { SecurityPage } from './pages/security.mjs';
import { SettingsPage } from './pages/settings.mjs';
import { SetupPage } from './pages/setup.mjs';
import { FirstPasskeyPage } from './pages/setup/first-passkey.mjs';
import { TunnelPage } from './pages/tunnel.mjs';
import { UpdatesPage } from './pages/updates.mjs';
import { UsagePage } from './pages/usage.mjs';

/** @import { AuthState, Markup } from './types.d.ts' */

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
  ['/updates', 'Updates', () => html`<${UpdatesPage} />`],
  ['/projects', 'Projects', () => html`<${ProjectsPage} />`],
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
  ['/security', 'Security', () => html`<${SecurityPage} />`],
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
const resolve = path => {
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

/**
 * Re-checks the session, e.g. when the live stream drops or a request comes
 * back unauthenticated.
 *
 * @returns {void}
 */
const recheckSession = () => {
  void refreshAuth();
};

/**
 * The dashboard of a signed-in user: live events, status, the shell and the
 * routed page.
 *
 * @returns {Markup} The shell
 */
const SignedIn = () => {
  const tunnel = useTunnel();
  const merges = useMergeResource();
  useEffect(() => {
    connectLive({ dropped: recheckSession });
    trackStatus();

    return () => {
      disconnectLive();
      stopStatus();
    };
  }, []);
  const { title, view } = resolve(location.value.path);
  const name = authState.value?.instance.name;
  return html`<${TunnelContext.Provider} value=${tunnel}
    ><${DraftScope} key=${authState.value?.user?.credentialId} name="dashboard"
      ><${DraftTitle}
        title=${`${title} · ${name && name !== 'vespiary' ? name : 'Vespiary'}`} />
      <${MergeContext.Provider} value=${merges}><${Shell}>${view}<//><//
      ><${UpgradeNotes} /><//
  ><//>`;
};

/**
 * What to show for the session state: an invite, an error, sign-in, first-run
 * setup, or the dashboard.
 *
 * @param {AuthState | null} state - The session state, null while loading
 * @param {Record<string, string> | null} invite - Parameters of an invite link
 * @returns {Markup} The screen
 */
const screen = (state, invite) => {
  if (invite) {
    return html`<${InvitePage} code=${invite.code} />`;
  }

  if (!state && authError.value) {
    return html`<${UnreachablePage}
      error=${authError.value}
      retry=${recheckSession}
    />`;
  }

  if (!state) {
    return html`<main class="auth-page">
      <${SkeletonCard} label="Connecting to Vespiary…" />
    </main>`;
  }

  if (state.authenticated) {
    return html`<${DraftProvider}
      scope=${state.user?.person?.id ?? state.user?.actor ?? 'session'}
      ><${SignedIn}
    /><//>`;
  }

  if (!state.setup.completed) {
    return html`<${DraftProvider} scope="setup"><${FirstPasskeyPage} /><//>`;
  }

  return html`<${LoginPage} />`;
};

/**
 * The whole app: the screen for the session state, toasts and confirmation
 * dialogs.
 *
 * @returns {Markup} The app
 */
const App = () => {
  const invite = match('/invite/:code', location.value.path);

  return html`${screen(authState.value, invite)}<${Toasts} /><${ConfirmHost} /><${TermsHost} />`;
};

onUnauthenticated(recheckSession);
await refreshAuth();
const root = /** @type {HTMLElement} */ (document.getElementById('app'));
// Preact keeps nodes it cannot reuse, so the static boot placeholder would stay
// below the app.
root.replaceChildren();
render(html`<${App} />`, root);
