import { Entry, KeyValues } from '../components/key-values.mjs';
import { NodeCard } from '../components/node-card.mjs';
import { Notice } from '../components/notice.mjs';
import {
  useCursorList,
  PagingFooter,
  useWindowedList,
} from '../components/paging.mjs';
import { Skeleton } from '../components/skeleton.mjs';
import { StatGrid } from '../components/stat-grid.mjs';
import {
  Badge,
  Card,
  Empty,
  ErrorNotice,
  Loaded,
  Loading,
  PageHeader,
  Stat,
  StateBadge,
  Time,
} from '../components/ui.mjs';
import { UsageWindows } from '../components/usage-windows.mjs';
import { api } from '../lib/api.mjs';
import { byDeadline } from '../lib/approvals.mjs';
import { CLUSTER_EVENTS } from '../lib/constants.mjs';
import {
  ago,
  compact,
  DASH,
  dateTime,
  totalTokens,
  usd,
} from '../lib/format.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { alerts } from '../lib/live.mjs';
import { loadCluster } from '../lib/node-stats.mjs';
import { isAdmin, pageAllowed } from '../lib/rights.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { status } from '../lib/status.mjs';
import { MAIN, orchestratorPath } from './orchestrator/fleet.mjs';
import { Activity } from './overview/activity.mjs';
import { GettingStarted } from './overview/getting-started.mjs';

/** @import { Markup, Status } from '../types.d.ts' */

/** How often the cluster reloads besides live events. */
const CLUSTER_REFRESH_MS = 15_000;

/** Most alerts listed. */
const ALERTS_SHOWN = 5;

/** Most running jobs listed. */
const RUNNING_SHOWN = 8;

/**
 * The latest alerts, if any.
 *
 * @returns {Markup} The notice, or nothing
 */
const RecentAlerts = () => {
  const { items, paging } = useWindowedList(alerts.value, '', ALERTS_SHOWN);
  if (alerts.value.length === 0) {
    return null;
  }

  return html`<${Notice} tone="warn" role="status" title="Recent alerts">
    <div
      class="overview-scroll"
      role="region"
      aria-label="Recent alerts list"
      tabindex="0"
    >
      <ul>
        ${items.map(
          alert =>
            html`<li>
              ${alert.data.text}
              <span class="muted small">(<${Time} at=${alert.at} />)</span>
            </li>`
        )}
      </ul>
      ${paging ? html`<${PagingFooter} paging=${paging} />` : null}
    </div>
    <a href=${href('/logs?category=alerts')}>See all alerts</a>
  <//>`;
};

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
          : 'Its provider gave no reset time, so Vespiary retries in an hour.'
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
 * @returns {string | undefined} e.g. `next expires in 9 minutes`, or nothing
 * when none waits
 */
const useNextExpiry = () => {
  const pending = useResource(
    signal =>
      api.get(`/approvals?state=pending&limit=1&fromExpiry=${Date.now()}`, {
        signal,
      }),
    [],
    { events: ['approval.*'] }
  );
  /** @type {{ expiresAt: number }[]} */
  const all = pending.data?.approvals ?? [];
  const now = Date.now();
  const [next] = byDeadline(all.filter(approval => approval.expiresAt > now));

  return next ? `next expires ${ago(next.expiresAt)}` : undefined;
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
      label="Open requests"
      value=${current.requests.open}
      href=${href('/requests')}
    />
    <${Stat}
      label="Pending approvals"
      value=${current.approvals.pending}
      href=${href('/approvals')}
      hint=${current.approvals.pending > 0 ? nextExpiry : undefined}
    />
    <${Stat}
      label="Tokens today"
      value=${compact(totalTokens(today))}
      href=${href('/usage')}
      hint=${usd(today?.costUsd ?? null)}
    />
  <//>`;
};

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
  const leaderName = leader
    ? `${leader.name}${leader.id === current?.node.id ? ' (this node)' : ''}`
    : DASH;

  const path = orchestratorPath(MAIN);

  return html`<${Card}
    title="Orchestrator"
    actions=${pageAllowed(path) ? html`<a class="button small" href=${href(path)}>Open</a>` : null}
  >
    ${
      orchestrator
        ? html`<${KeyValues}>
            <${Entry} term="State"
              ><${StateBadge} state=${orchestrator.state}
            /><//>
            <${Entry} term="Since"><${Time} at=${orchestrator.at} /><//>
            ${orchestrator.provider ? html`<${Entry} term="Provider">${orchestrator.provider}<//>` : null}
            ${orchestrator.model ? html`<${Entry} term="Model">${orchestrator.model}<//>` : null}
            <${Entry} term="Leader">${leaderName}<//>
            ${orchestrator.usageWindows?.length ? html`<${Entry} term="Usage limits"><${UsageWindows} windows=${orchestrator.usageWindows} /><//>` : null}
          <//>`
        : html`<${Loading} />`
    }
  <//>`;
};

/**
 * The jobs running now, linked.
 *
 * @returns {Markup} The card
 */
const RunningJobs = () => {
  const running = useCursorList(
    'running',
    async (after, signal) => {
      const params = new URLSearchParams({
        state: 'running',
        limit: String(RUNNING_SHOWN),
      });
      if (after) {
        params.set('after', after);
      }
      const page = await api.get(`/queue?${params}`, { signal });
      return { items: page.jobs, next: page.next };
    },
    ['job.*']
  );
  const { items, paging } = running;
  return html`<${Card}
    title="Running jobs"
    actions=${html`<a class="button small" href=${href('/queue')}>Queue</a>`}
  >
    <div
      class="overview-scroll"
      role="region"
      aria-label="Running jobs list"
      tabindex="0"
    >
      <${ErrorNotice} error=${running.error} retry=${running.reload} />
      <${Loaded}
        loading=${running.loading}
        skeleton=${html`<${Skeleton} />`}
        empty=${!items.length}
        fallback=${html`<p class="muted small">Nothing is running.</p>`}
      >
        <ul class="bar-list">
          ${items.map(
            job =>
              html`<li class="row between small">
                <a href=${href(jobPath(job.id))}>${job.title}</a>
                <span class="muted"
                  >${job.provider} · <${Time} at=${job.startedAt}
                /></span>
              </li>`
          )}
        </ul>
        ${paging.busy ? html`<${Skeleton} />` : null}<${PagingFooter}
          paging=${paging}
        />
      <//>
    </div>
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
const Hosts = ({ nodes, total }) => {
  /** @type {any[]} */
  const list = nodes.data?.nodes ?? [];
  const { items, paging } = useWindowedList(list);

  return html`<section aria-labelledby="hosts-title" class="stack">
    <div class="row between">
      <h2 id="hosts-title">Hosts</h2>
      ${total === undefined ? null : html`<${Badge} plain=${true}>${total} ${total === 1 ? 'node' : 'nodes'}<//>`}
    </div>
    <div
      class="overview-scroll"
      role="region"
      aria-label="Hosts list"
      tabindex="0"
    >
      <${ErrorNotice} error=${nodes.error} retry=${nodes.reload} />
      <${Loaded}
        loading=${nodes.loading}
        skeleton=${html`<${Skeleton} grid="grid" />`}
        empty=${list.length === 0}
        fallback=${html`<${Empty} title="No nodes yet" />`}
      >
        <div class="grid">
          ${items.map(node => html`<${NodeCard} node=${node} />`)}
        </div>
        ${paging ? html`<${PagingFooter} paging=${paging} />` : null}
      <//>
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
  const current = status.value;
  const leader = nodes.data?.nodes.find(node => node.leader);

  return html`<${PageHeader}
      title="Overview"
      description="What the hive is doing right now."
    />
    <div class="stack">
      ${isAdmin() ? html`<${GettingStarted} />` : null}
      <${UsageLimitBanner} current=${current} />
      <${RecentAlerts} />
      ${current ? html`<${Stats} current=${current} />` : html`<${Loading} />`}
      <div class="overview-panels">
        <div class="stack">
          <${OrchestratorCard} current=${current} leader=${leader} />
          <${RunningJobs} />
        </div>
        <${Activity} />
      </div>
      <${Hosts} nodes=${nodes} total=${current?.nodes.total} />
    </div>`;
};
