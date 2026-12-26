import { AgentLabel } from '../components/agent-label.mjs';
import { CapacityPanel } from '../components/capacity-panel.mjs';
import { HeldJobs } from '../components/held-jobs.mjs';
import { Entry, KeyValues } from '../components/key-values.mjs';
import { ActiveJobList, NodeCard } from '../components/node-card.mjs';
import { Notice } from '../components/notice.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { StatGrid } from '../components/stat-grid.mjs';
import { TermsBanner, pendingReviews } from '../components/terms.mjs';
import { Badge } from '../components/ui/badge.mjs';
import { Card } from '../components/ui/card.mjs';
import { Empty } from '../components/ui/empty.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { Loaded } from '../components/ui/loaded.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { Stat } from '../components/ui/stat.mjs';
import { StateBadge } from '../components/ui/state-badge.mjs';
import { Time } from '../components/ui/time.mjs';
import { usageCost } from '../components/usage-cost.mjs';
import { UsageWindows } from '../components/usage-windows.mjs';
import { api } from '../lib/api.mjs';
import { byDeadline } from '../lib/approvals.mjs';
import { CLUSTER_EVENTS } from '../lib/constants.mjs';
import { ago, compact, DASH, dateTime, totalTokens } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { loadCluster } from '../lib/node-stats.mjs';
import { isAdmin, pageAllowed } from '../lib/rights.mjs';
import { href } from '../lib/router.mjs';
import { status } from '../lib/status.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { AlertFeed } from './alerts.mjs';
import { MAIN, orchestratorPath } from './orchestrator/fleet.mjs';
import { Activity } from './overview/activity.mjs';
import { GettingStarted } from './overview/getting-started.mjs';
import { ReviewOverview } from './overview/reviews.mjs';
import { activeJobs } from './queue/jobs.mjs';
import { RequestBacklog } from './requests/request-backlog.mjs';

/** @import { Markup, Status } from '../types.d.ts' */

/** How often the cluster reloads besides live events. */
const CLUSTER_REFRESH_MS = 15_000;

/**
 * A banner while the orchestrator waits for its provider's usage limit to
 * reset.
 *
 * @param {{ current: Status | null }} props - The daemon status
 * @returns {Markup} The banner, or nothing
 */
const UsageLimitBanner = ({ current }) => {
  /** @type {{ text: string, resetsAt: number | null, since: number } | null | undefined} */
  const limited = current?.orchestrator.usageLimited;
  if (!limited) {
    return null;
  }

  return html`<${Notice}
    tone="danger"
    role="alert"
    title="The orchestrator is paused on its usage limit"
  >
    <p>
      ${
        limited.resetsAt
          ? html`It resets ${dateTime(limited.resetsAt)}.`
          : 'No reset time is known, so Vespiary tries again every hour.'
      }
      Running jobs keep going, and chat messages are saved for when it resumes.
      Paused since <${Time} at=${limited.since} />.
    </p>
    <p class="muted small">${limited.text}</p>
  <//>`;
};

/**
 * When the first pending approval expires, for the approvals tile. One past
 * its deadline is left out: it counts as denied, and the tile's count leaves
 * it out too.
 *
 * @returns {string | undefined} e.g. `9 min left`, or nothing
 * when none waits
 */
const useNextExpiry = () => {
  const pending = useResource(
    signal =>
      api.get(
        `/approvals?view=summary&state=pending&limit=1&fromExpiry=${Date.now()}`,
        {
          signal,
        }
      ),
    [],
    { events: ['approval.*'] }
  );
  /** @type {{ expiresAt: number }[]} */
  const all = pending.data?.approvals ?? [];
  const now = Date.now();
  const [next] = byDeadline(all.filter(approval => approval.expiresAt > now));

  return next
    ? `${ago(next.expiresAt, true).replace(/^in /, '')} left`
    : undefined;
};

/**
 * Job, request, approval and token counts, each linked to its page.
 *
 * @param {{ current: Status }} props - The daemon status
 * @returns {Markup} The stat row
 */
const Stats = ({ current }) => {
  const nextExpiry = useNextExpiry();
  const { jobs } = current;
  const today = current.usage.today;
  const cost = usageCost(today);

  return html`<${StatGrid} class="overview-stats">
    <${Stat}
      label="Running"
      value=${(jobs.running ?? 0) + (jobs.leased ?? 0)}
      href=${href('/queue?state=running')}
    />
    <${Stat} label="Queued" value=${jobs.queued ?? 0} href=${href('/queue')} />
    <${Stat}
      label="Parked"
      value=${jobs.parked ?? 0}
      href=${href('/queue?state=parked')}
    />
    <${Stat}
      label="Failed"
      value=${jobs.failed ?? 0}
      href=${href('/queue?state=failed')}
    />
    <${Stat}
      label="Requests"
      value=${current.requests.waiting ?? current.requests.open}
      href=${href('/requests')}
    />
    <${Stat}
      label="Approvals"
      value=${current.approvals.pending}
      href=${href('/approvals')}
      hint=${current.approvals.pending > 0 ? nextExpiry : undefined}
    />
    <${Stat}
      label="Tokens today"
      value=${compact(totalTokens(today))}
      href=${href('/usage')}
      hint=${cost.label === DASH ? undefined : cost.label}
      detail=${cost.detail}
    />
  <//>`;
};

/**
 * The way from a card to the page with all of it, at the card's end.
 *
 * @param {{ href: string, children: Markup }} props - Where, and its words
 * @returns {Markup} The link
 */
const MoreLink = ({ href: to, children }) =>
  html`<footer class="card-more"><a href=${to}>${children}</a></footer>`;

/**
 * The orchestrator's state, provider, model and the cluster leader, with a
 * link to its page for those who may open it.
 *
 * @param {{ current: Status | null, leader: any }} props - The daemon status
 * and the leading node
 * @returns {Markup} The card
 */
const OrchestratorCard = ({ current, leader }) => {
  const orchestrator = current?.orchestrator;
  if (!orchestrator) {
    return html`<${SkeletonCard}
      class="overview-orchestrator"
      label="Loading orchestrator"
    />`;
  }
  const leaderName = leader
    ? `${leader.name}${leader.id === current?.node.id ? ' (this node)' : ''}`
    : DASH;

  const path = orchestratorPath(MAIN);

  return html`<${Card} class="overview-orchestrator" title="Orchestrator">
    <${KeyValues}>
      <${Entry} term="State"><${StateBadge} state=${orchestrator.state} /><//>
      <${Entry} term="Since"><${Time} at=${orchestrator.at} /><//>
      ${orchestrator.provider ? html`<${Entry} term="Agent"><${AgentLabel} agent=${orchestrator} /><//>` : null}
      <${Entry} term="Leader">${leaderName}<//>
      ${orchestrator.usageWindows?.length ? html`<${Entry} term="Usage limits"><${UsageWindows} windows=${orchestrator.usageWindows} /><//>` : null}
    <//>
    ${pageAllowed(path) ? html`<${MoreLink} href=${href(path)}>Open the orchestrator<//>` : null}
  <//>`;
};

/** How many running jobs the card lists. */
const JOBS_SHOWN = 5;

/**
 * The jobs running now, linked.
 *
 * @returns {Markup} The card
 */
const RunningJobs = () => {
  const running = useResource(
    signal => activeJobs(new URLSearchParams({ state: 'running' }), signal),
    [],
    { events: ['job.*'] }
  );
  if (running.loading) {
    return html`<${SkeletonCard}
      shape="list"
      rows=${2}
      class="overview-jobs"
      label="Loading running jobs"
    />`;
  }
  /** @type {any[]} */
  const items = running.data?.jobs ?? [];
  return html`<${Card} class="overview-jobs" title="Running jobs">
    <${ErrorNotice} error=${running.error} retry=${running.reload} />
    <${Loaded}
      empty=${!items.length}
      fallback=${html`<p class="muted small">Nothing is running.</p>`}
    >
      <${ActiveJobList}
        jobs=${items.slice(0, JOBS_SHOWN)}
        label="Running jobs"
        reload=${running.reload}
      />
    <//>
    <${MoreLink}
      href=${href(items.length > JOBS_SHOWN ? '/queue?state=running' : '/queue')}
      >${items.length > JOBS_SHOWN ? `View all ${items.length}` : 'Open the queue'}<//
    >
  <//>`;
};

/**
 * Every node of the cluster as a card.
 *
 * @param
 * {{ nodes: { data: any, error: Error | null, loading: boolean, reload: () => Promise<void> }, total: number | undefined }}
 * props - The cluster resource and the node count of the status
 * @returns {Markup} The section
 */
export const Hosts = ({ nodes, total }) => {
  /** @type {any[]} */
  const list = nodes.data?.nodes ?? [];

  return html`<section aria-labelledby="hosts-title" class="stack">
    <header class="row between overview-hosts-header">
      <h2 id="hosts-title">Hosts</h2>
      ${total === undefined ? null : html`<${Badge} plain=${true}>${total} ${total === 1 ? 'node' : 'nodes'}<//>`}
    </header>
    <div>
      <${ErrorNotice} error=${nodes.error} retry=${nodes.reload} />
      <${Loaded}
        loading=${nodes.loading}
        skeleton=${html`<${SkeletonCard} label="Loading nodes" grid="grid overview-hosts" />`}
        empty=${list.length === 0}
        fallback=${html`<${Empty} title="No nodes yet" />`}
      >
        <div class="grid overview-hosts">
          ${list.map(node => html`<${NodeCard} key=${node.id} brief node=${node} />`)}
        </div>
      <//>
      ${list.length > 0 && html`<${MoreLink} href=${href('/nodes')}>View all nodes<//>`}
    </div>
  </section>`;
};

/**
 * What the hive is doing right now.
 *
 * @returns {Markup} The page
 */
export const OverviewPage = () => {
  const nodes = useResource(loadCluster, [], {
    events: CLUSTER_EVENTS,
    intervalMs: CLUSTER_REFRESH_MS,
  });
  const capacity = useResource(signal => api.get('/capacity', { signal }), [], {
    events: ['job.*'],
    intervalMs: CLUSTER_REFRESH_MS,
  });
  const current = status.value;
  const leader = nodes.data?.nodes.find(node => node.leader);

  return html`<${PageHeader}
      title="Overview"
      description="What the hive is doing right now."
    />
    <div class="stack">
      ${isAdmin() ? html`<${TermsBanner} reviews=${pendingReviews.value} /><${GettingStarted} />` : null}
      ${current?.redMain?.map(r => html`<${Notice} tone="danger" role="status" title=${`CI red on ${r.branch}`}><a href=${href(`/projects?ci=${encodeURIComponent(r.project)}`)}>${r.name}</a> · ${r.detail}<//>`)}
      <${HeldJobs} />
      <${UsageLimitBanner} current=${current} />
      ${
        (current?.approvals.staleDecisions ?? 0) > 0
          ? html`<${Notice} tone="warning" title="Owner decisions overdue">
              <p>
                <a href=${href('/approvals')}>Open Approvals</a> to review
                decisions waiting longer than one hour.
              </p>
            <//>`
          : null
      }
      <${RequestBacklog} count=${current?.requests.behind} />
      ${current ? html`<${Stats} current=${current} />` : html`<${SkeletonCard} shape="stat" count=${7} grid="stats overview-stats" label="Loading statistics" />`}
      <div class="overview-panels">
        <${OrchestratorCard} current=${current} leader=${leader} />
        <${RunningJobs} />
        <${ReviewOverview} />
        ${capacity.loading ? html`<${SkeletonCard} class="capacity" label="Loading capacity" />` : html`<${CapacityPanel} ...${capacity.error ? { pool: null } : capacity.data} />`}
        <${Activity} />
        <${AlertFeed} />
      </div>
      <${Hosts} nodes=${nodes} total=${current?.nodes.total} />
    </div>`;
};
