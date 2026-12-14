import { useEffect } from "preact/hooks";

import { ConfirmHost } from "./components/dialog.js";
import { Shell } from "./components/layout.js";
import { Empty, Loading, PageHeader, Toasts } from "./components/ui.js";
import { onUnauthenticated } from "./lib/api.js";
import { html, render } from "./lib/html.js";
import { connectLive, disconnectLive } from "./lib/live.js";
import { location, match } from "./lib/router.js";
import { authError, authState, refreshAuth } from "./lib/session.js";
import { trackStatus } from "./lib/status.js";
import { AccountsPage } from "./pages/accounts.js";
import { ApprovalsPage } from "./pages/approvals.js";
import { FirstPasskeyPage, InvitePage, LoginPage, UnreachablePage } from "./pages/auth.js";
import { JobPage } from "./pages/job.js";
import { MessagingPage } from "./pages/messaging.js";
import { NodesPage } from "./pages/nodes.js";
import { OrchestratorPage } from "./pages/orchestrator.js";
import { OverviewPage } from "./pages/overview.js";
import { ProjectsPage } from "./pages/projects.js";
import { QueuePage } from "./pages/queue.js";
import { RequestsPage } from "./pages/requests.js";
import { SecurityPage } from "./pages/security.js";
import { SettingsPage } from "./pages/settings.js";
import { SetupPage } from "./pages/setup.js";
import { UsagePage } from "./pages/usage.js";

/** @type {[string, string, (params: Record<string, string>) => any][]} pattern, title, page */
const ROUTES = [
  ["/", "Overview", () => html`<${OverviewPage} />`],
  ["/queue", "Queue", () => html`<${QueuePage} />`],
  ["/jobs/:id", "Job", (params) => html`<${JobPage} id=${params.id} />`],
  ["/orchestrator", "Orchestrator", () => html`<${OrchestratorPage} />`],
  ["/requests", "Requests", () => html`<${RequestsPage} />`],
  ["/requests/:id", "Requests", (params) => html`<${RequestsPage} id=${params.id} />`],
  ["/approvals", "Approvals", () => html`<${ApprovalsPage} />`],
  ["/usage", "Usage", () => html`<${UsagePage} />`],
  ["/nodes", "Nodes", () => html`<${NodesPage} />`],
  ["/projects", "Projects", () => html`<${ProjectsPage} />`],
  ["/accounts", "Accounts", () => html`<${AccountsPage} />`],
  ["/messaging", "Messaging & people", () => html`<${MessagingPage} />`],
  ["/settings", "Settings", () => html`<${SettingsPage} />`],
  ["/settings/:section", "Settings", (params) => html`<${SettingsPage} section=${params.section} />`],
  ["/security", "Security", () => html`<${SecurityPage} />`],
  ["/setup", "Setup", () => html`<${SetupPage} />`],
  ["/setup/:step", "Setup", (params) => html`<${SetupPage} step=${params.step} />`],
];

/** @param {string} path */
function resolve(path) {
  for (const [pattern, title, page] of ROUTES) {
    const params = match(pattern, path);
    if (params) return { title, view: page(params) };
  }
  return {
    title: "Not found",
    view: html`<${PageHeader} title="Not found" />
      <${Empty} title="This page does not exist"
        ><p><a href="#/">Back to the overview</a></p><//
      >`,
  };
}

function SignedIn() {
  useEffect(() => {
    connectLive({ dropped: () => void refreshAuth() });
    trackStatus();
    return () => disconnectLive();
  }, []);
  const { title, view } = resolve(location.value.path);
  useEffect(() => {
    const name = authState.value?.instance.name;
    document.title = `${title} · ${name && name !== "vespiary" ? name : "Vespiary"}`;
  }, [title]);
  return html`<${Shell}>${view}<//>`;
}

function App() {
  const state = authState.value;
  const path = location.value.path;
  const invite = match("/invite/:code", path);

  return html`${screen(state, invite)}<${Toasts} /><${ConfirmHost} />`;
}

/**
 * @param {import('./lib/session.js').AuthState | null} state
 * @param {Record<string, string> | null} invite
 */
function screen(state, invite) {
  if (invite) return html`<${InvitePage} code=${invite.code} />`;
  if (!state && authError.value) {
    return html`<${UnreachablePage} error=${authError.value} retry=${() => void refreshAuth()} />`;
  }
  if (!state) return html`<main class="auth-page"><${Loading} label="Connecting to Vespiary…" /></main>`;
  if (state.authenticated) return html`<${SignedIn} />`;
  if (!state.setup.completed) return html`<${FirstPasskeyPage} />`;
  return html`<${LoginPage} />`;
}

onUnauthenticated(() => void refreshAuth());
void refreshAuth();
const root = /** @type {HTMLElement} */ (document.getElementById("app"));
// Preact keeps nodes it cannot reuse, so the static boot placeholder would stay below the app.
root.replaceChildren();
render(html`<${App} />`, root);
