import { CliCommands } from '../components/cli-commands.mjs';
import { Icon } from '../components/icons.mjs';
import { Notice } from '../components/notice.mjs';
import { TabPanel, Tabs } from '../components/tabs.mjs';
import { reviewExisting } from '../components/terms.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { providerLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { navigate } from '../lib/router.mjs';
import { status } from '../lib/status.mjs';
import { AccountsPanel } from './accounts.mjs';
import { GitPanel } from './git.mjs';
import { needsReview } from './integrations/card.mjs';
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

/** @import { Markup, Status, WaitingJob } from '../types.d.ts' */

const PANELS = /** @type {Record<string,(props:{name?:string})=>Markup>} */ ({
  models: ModelsPanel,
  git: GitPanel,
  files: RemotesPanel,
  runners: RunnersPanel,
  chat: ChannelsPanel,
});

/**
 * @param {{section?:string}} props - Explicit view, or the last selection
 * @returns {Markup} Every integration for an owner, and the runner pools alone
 * for whoever runs them
 */
export const IntegrationsPage = ({ section }) =>
  isAdmin()
    ? html`<${Integrations} section=${section} />`
    : html`<${PageHeader}
          title="Runners"
          description="Runner pools on your nodes."
        />
        <${RunnersPanel} />`;

/**
 * @param {{section?:string}} props - Explicit view, or the last selection
 * @returns {Markup} Integration navigation and the selected section
 */
const Integrations = ({ section }) => {
  const { list, reports } = useInventory();
  const items = list.data?.integrations ?? [];
  const counts = attentionCounts(items, reports.data?.nodes ?? []);
  const { tab, select } = useIntegrationView(section);
  const Panel = PANELS[tab];

  let content;
  if (tab === 'agents') {
    content = html`<${ErrorNotice}
        title="Couldn’t check agent terms"
        error=${list.error}
        retry=${list.reload}
      />
      <${AccountsPanel} reviews=${agentReviews(list)} />`;
  } else if (Panel) {
    content = html`<${Panel} />`;
  } else {
    content = html`<${Store}
      list=${list}
      reports=${reports}
      marketplace=${tab === 'marketplace'}
    />`;
  }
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
      ${['agents', 'installed'].includes(tab) && html`<${LoginScope} />`}
      ${tab === 'installed' && html`<${InstalledActions} />`} ${content}
    <//>`;
};

/**
 * A missing account has unknown terms. Only a known account without a
 * review action can sign in.
 * @param {ReturnType<typeof useInventory>['list']} list - Current inventory
 * @returns {Map<string, (() => Promise<boolean>) | undefined>} Reviews by account
 */
function agentReviews(list) {
  const reviews = new Map();
  if (list.loading || list.error) {
    return reviews;
  }
  for (const item of list.data?.integrations ?? []) {
    if (item.group === 'agent') {
      reviews.set(
        item.ref,
        needsReview(item)
          ? () => reviewExisting([item], list.reload)
          : undefined
      );
    }
  }
  return reviews;
}

/** Leads from installed tools to the Marketplace.
 * @returns {Markup} The installed-view shortcuts and CLI commands
 */
function InstalledActions() {
  return html`<div class="row end control-row top-actions" data-size="medium">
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

/**
 * @param {Status} current - Last status from the dashboard node
 * @returns {Markup} Where the orchestrator is waiting for a login
 */
const orchestratorLogin = ({ node, nodes, orchestrator }) => {
  const host =
    orchestrator.nodeId === node.id
      ? node
      : nodes?.list.find(entry => entry.id === orchestrator.nodeId);
  const remote = host && host.id !== node.id;
  return html`<p>
    The orchestrator${host ? ` on ${host.name}` : ''} needs to sign
    in${orchestrator.provider ? ` to ${providerLabel(orchestrator.provider)}` : ''}.
    ${remote && orchestrator.accountId && html` For a CLI account, run <code>vespiary accounts login ${orchestrator.accountId}</code> on ${host.name}.`}
    ${host && !orchestrator.accountId && html` Run <code>vespiary orchestrator attach</code> on ${host.name} to sign in there.`}
  </p>`;
};

/**
 * CLI logins belong to the answering node. A remote hold identifies the
 * provider but cannot tell us which accounts exist in a satellite's store.
 * @returns {Markup} Where to sign in and how to reach another node
 */
export const LoginScope = () => {
  const current = status.value;
  if (!current?.node) {
    return null;
  }
  const { node, nodes, orchestrator, held } = current;
  const waiting = signedOutProviders(held);
  const login = orchestrator?.state === 'needs_login';
  const cluster =
    nodes?.total > 1 || ['member', 'satellite'].includes(node.mode);
  if (!cluster && !login && !waiting.size) {
    return null;
  }
  return html`<${Notice} tone=${login || waiting.size ? 'warn' : 'info'}>
    <p>
      CLI sign-in runs on the node serving this dashboard (currently
      ${node.name}).
    </p>
    ${login && orchestratorLogin(current)}
    ${[...waiting.values()].map(job => signedOut(job, node.id))}
    ${cluster && html`<p>The lead node also signs satellites in: under Agent CLIs on other nodes on its Agents tab, or under Other nodes on a CLI account’s own page. Otherwise, on the other node, run <code>vespiary accounts ls</code> to check its account labels, then <code>vespiary accounts login provider/label</code>.</p>`}
  <//>`;
};

/**
 * @param {WaitingJob} job - One hold for this node and provider
 * @param {string} local - Dashboard node
 * @returns {Markup} Where the provider needs a login
 */
const signedOut = ({ provider, node }, local) =>
  html`<p>
    ${providerLabel(provider)} is signed out on ${node.name}.
    ${node.id !== local && html` For the default account, run <code>vespiary accounts login ${provider}/default</code> there. If there’s no account, run <code>vespiary accounts add ${provider} --cli-login --login</code>.`}
  </p>`;

/**
 * @param {Status['held']} held - Queue holds
 * @returns {Map<string, WaitingJob>} One job per signed-out provider and node
 */
const signedOutProviders = held => {
  /** @type {Map<string, WaitingJob>} */
  const waiting = new Map();
  for (const job of held?.waiting ?? []) {
    if (job.signedOut) {
      waiting.set(`${job.node.id}:${job.provider}`, job);
    }
  }
  return waiting;
};
