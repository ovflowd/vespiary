import { useContext, useState } from 'preact/hooks';

import { LineChart } from '../components/chart.mjs';
import { CliCommands } from '../components/cli-commands.mjs';
import { Modal } from '../components/dialog.mjs';
import { Icon } from '../components/icons.mjs';
import { LiveBadge } from '../components/live-badge.mjs';
import { NodeCard } from '../components/node-card.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { Tooltip } from '../components/tooltip.mjs';
import { TunnelSettings } from '../components/tunnel-summary.mjs';
import { Badge } from '../components/ui/badge.mjs';
import { Card } from '../components/ui/card.mjs';
import { Empty } from '../components/ui/empty.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { Loaded } from '../components/ui/loaded.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { api } from '../lib/api.mjs';
import { CLUSTER_EVENTS } from '../lib/constants.mjs';
import { pct } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { useListActions } from '../lib/list-actions.mjs';
import { cpuScale, loadCluster } from '../lib/node-stats.mjs';
import { useUpdates } from '../lib/resources.mjs';
import { isAdmin, mayEverywhere } from '../lib/rights.mjs';
import { href } from '../lib/router.mjs';
import { loadSection } from '../lib/settings.mjs';
import { status } from '../lib/status.mjs';
import {
  TunnelContext,
  tunnelConnectedCount,
  tunnelState,
} from '../lib/tunnel.mjs';
import { availableUpdates } from '../lib/updates.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { AddNodeDialog } from './nodes/add-node.mjs';
import { NodeCapabilities } from './nodes/capabilities.mjs';
import { NodeFiles } from './nodes/files.mjs';
import { Housekeeping } from './nodes/housekeeping.mjs';
import { NodeLimits } from './nodes/limits.mjs';
import { NodeActions, drainAction } from './nodes/node-actions.mjs';
import { reachBadge } from './nodes/reach.mjs';
import { NodeTunnel } from './nodes/tunnel.mjs';
import { NodeInfo, NodeUpdatesPanel } from './nodes/versions.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { NodeDialogKind } from './nodes/node-actions.mjs' */

const HOUR_MS = 3_600_000;

/** The CPU history window, in minutes, for its caption. */
const HISTORY_MINUTES = HOUR_MS / 60_000;

/** Height of the CPU sparkline in pixels; the stylesheet matches it in px. */
const SPARK_HEIGHT = 56;

/** How often the CPU history reloads. */
const HISTORY_REFRESH_MS = 30_000;

/** How often the cluster reloads besides live events. */
const CLUSTER_REFRESH_MS = 15_000;

/**
 * Caption of the CPU sparkline: what it shows, and the peak and scale that
 * make an almost flat line readable.
 *
 * @param {{ detail: string }} props - Peak and scale
 * @returns {Markup} The caption content
 */
const CpuCaption = ({ detail }) =>
  html`<span>CPU, last ${HISTORY_MINUTES} min</span>
    <span class="muted">${detail}</span>`;

/**
 * A sparkline of a node's CPU over the last hour, in a frame of fixed height.
 *
 * @param {{ nodeId: string }} props - The node
 * @returns {Markup} The chart, or nothing until there are samples
 */
const CpuHistory = ({ nodeId }) => {
  const samples = useResource(
    // `since` is computed per load, so each refresh asks for the last hour,
    // not for everything since the page opened.
    signal =>
      api.get(
        `/nodes/${encodeURIComponent(nodeId)}/samples?since=${Date.now() - HOUR_MS}&limit=720`,
        { signal }
      ),
    [nodeId],
    { intervalMs: HISTORY_REFRESH_MS }
  );
  /** @type {any[]} */
  const points = samples.data?.samples ?? [];
  if (points.length < 2) {
    return null;
  }

  /** @type {(number | null)[]} */
  const values = points.map(point => point.cpuPct);
  const { peak, ceiling } = cpuScale(values);

  return html`<${LineChart}
    x=${points.map(point => point.at)}
    series=${[{ label: 'CPU %', values }]}
    caption=${html`<${CpuCaption}
      detail=${`peak ${pct(peak)} · scale 0–${ceiling}%`}
    />`}
    summary=${`CPU over the last ${HISTORY_MINUTES} minutes: now ${pct(points.at(-1)?.cpuPct)}, peak ${pct(peak)}, on a scale of 0 to ${ceiling}%.`}
    height=${SPARK_HEIGHT}
    spark=${true}
    min=${0}
    max=${ceiling}
    windowMs=${HOUR_MS}
  />`;
};

/** The title of each node dialog. */
const DIALOG_TITLES = {
  housekeeping: 'Housekeeping on',
  update: 'Updates on',
  files: 'Files on',
  tunnel: 'Tunnel of',
  info: '',
  limits: 'Settings of',
};

/**
 * The CLI commands of a node dialog.
 *
 * @param {NodeDialogKind} kind - Which dialog
 * @param {any} node - Its node
 * @returns {string[]} The commands
 */
const dialogCommands = (kind, node) => {
  switch (kind) {
    case 'housekeeping':
      return [`vespiary janitor run --node ${node.id}`];
    case 'limits':
      return [`vespiary nodes limits ${node.id}`];
    case 'update':
      return [`vespiary updates ls --node ${node.id}`];
    case 'files':
      return (node.capabilities ?? []).includes('files')
        ? [`vespiary nodes files ls ${node.id} <root>`]
        : [`vespiary nodes capabilities ${node.id} --enable files`];
    case 'tunnel':
      return [
        `vespiary nodes tunnel ${node.id}`,
        // Mends it when the machine moved or its key is gone there. Without the
        // name, which the node chose: people run this in their own shell.
        ...(node.forward ? ['vespiary nodes add --ssh <host>'] : []),
      ];
    default:
      return [`vespiary updates ls --all --node ${node.id}`];
  }
};

/**
 * What a node dialog holds.
 *
 * @param
 * {{ kind: NodeDialogKind, node: any, selfId: string | undefined, reload: () => Promise<void> }}
 * props - Which dialog, its node, the node serving the dashboard and a reload
 * of the page
 * @returns {Markup} The dialog's content
 */
const DialogBody = ({ kind, node, selfId, reload }) => {
  switch (kind) {
    case 'housekeeping':
      return html`<${Housekeeping} node=${node} selfId=${selfId} />`;
    case 'update':
      return html`<${NodeUpdatesPanel} node=${node} />`;
    case 'limits':
      return html`<${NodeLimits} node=${node} reload=${reload} />`;
    case 'tunnel':
      return html`<${NodeTunnel} node=${node} />`;
    case 'files':
      return html`<${NodeFiles}
        node=${node}
        selfId=${selfId}
        reload=${reload}
      />`;
    default:
      return html`<${NodeInfo} node=${node} />`;
  }
};

/**
 * The open dialog of one node: its settings, housekeeping, updates, shared
 * files, tunnel or info.
 *
 * @param
 * {{ dialog: { kind: NodeDialogKind, node: any } | null, selfId: string | undefined, onClose: () => void, reload: () => Promise<void> }}
 * props - The dialog and its node (null when none is open), the node serving
 * the dashboard, how to close it and a reload of the page
 * @returns {Markup} The dialog
 */
export const NodeDialog = ({ dialog, selfId, onClose, reload }) =>
  html`<${Modal}
    open=${Boolean(dialog)}
    title=${dialog ? `${DIALOG_TITLES[dialog.kind]} ${dialog.node.name}`.trim() : ''}
    onClose=${onClose}
    wide=${true}
    actions=${dialog ? html`<${CliCommands} commands=${dialogCommands(dialog.kind, dialog.node)} />` : null}
  >
    ${dialog ? html`<${DialogBody} ...${dialog} selfId=${selfId} reload=${reload} />` : null}
  <//>`;

/**
 * Why this dashboard cannot reach a node, as a badge whose tooltip says why.
 *
 * @param {{ node: any, selfId: string | undefined }} props - The node and
 * the node serving the dashboard
 * @returns {Markup} The badge, or nothing when it can
 */
const ReachBadge = ({ node, selfId }) => {
  const badge = reachBadge(node, selfId);

  return badge
    ? html`<${Badge} tone=${badge.tone} detail=${badge.detail}
        >${badge.text}<//
      >`
    : null;
};

/**
 * How many components can be updated on each node.
 *
 * @returns {Map<string, number>} Node id to its count
 */
const useUpdateCounts = () => {
  const updates = useUpdates();
  /** @type {any[]} */
  const nodes = updates.data?.nodes ?? [];

  return new Map(nodes.map(node => [node.id, availableUpdates(node).length]));
};

/** @returns {boolean} Whether the viewer drains and resumes nodes */
const operatesAll = () => mayEverywhere('operate');

/**
 * Every node's card, with its CPU history, capabilities and actions.
 *
 * @param
 * {{ nodes: any[], selfId: string | undefined, open: (kind: NodeDialogKind, nodeId: string) => void, reload: () => Promise<void> }}
 * props - The nodes, the node serving the dashboard, how to open a node's
 * dialog, and a reload of the page
 * @returns {Markup} The grid
 */
const NodeGrid = ({ nodes, selfId, open, reload }) => {
  const counts = useUpdateCounts();
  const manages = mayEverywhere('manage');
  const defaults = useResource(
    async () => (manages ? loadSection('swarm') : null),
    [manages],
    { events: ['settings.changed'], intervalMs: 60_000 }
  );

  const bulk = useListActions(
    nodes,
    [drainAction(true), drainAction(false)],
    reload,
    { allowed: operatesAll }
  );
  return html`<h2 class="sr-only">Cluster members</h2>
    ${bulk.bar}
    <div class="grid node-grid">
      ${nodes.map(
        node =>
          html`<${NodeCard}
            reload=${reload}
            key=${node.id}
            node=${node}
            status=${html`${bulk.check(node)}<${ReachBadge} node=${node} selfId=${selfId} />`}
          >
            <${CpuHistory} nodeId=${node.id} />
            <${NodeCapabilities} node=${node} reload=${reload} />
            <${NodeActions}
              node=${node}
              selfId=${selfId}
              updates=${counts.get(node.id) ?? 0}
              models=${defaults.data}
              open=${(/** @type {NodeDialogKind} */ kind) => open(kind, node.id)}
              reload=${reload}
            />
          <//>`
      )}
    </div>`;
};

const TUNNEL_ICONS = {
  idle: 'circleStop',
  listening: 'link',
  degraded: 'alert',
};

/**
 * Offer enrollment and tunnel controls according to the node's role.
 *
 * @param {{ description: string, admin: boolean, mode?: string, onAdd: () => void }} props - Cluster summary, permissions, and add action
 * @returns {Markup} The Nodes page header
 */
export const NodesHeader = ({ description, admin, mode, onAdd }) => {
  const tunnel = useContext(TunnelContext);
  const view = tunnel?.data;
  const state = tunnelState(view, tunnel?.error);
  const connected = tunnelConnectedCount(view, tunnel?.error);
  const label = `Tunnel: ${state}${connected === null ? '' : `, ${connected} connected`}`;
  const canAdd = admin && mode && mode !== 'satellite';
  return html`<${PageHeader}
    title="Nodes"
    badge=${html`<${LiveBadge} />`}
    description=${description}
  >
    ${
      canAdd && (view?.satellites?.length || state === 'degraded')
        ? html`<${Tooltip} content=${label} toggleOnClick=${false}>
            <a
              class="button icon ghost tunnel-status-link"
              href=${href('/tunnel')}
              aria-label=${label}
              data-state=${state}
            >
              <${Icon} name=${TUNNEL_ICONS[state]} />
            </a>
          <//>`
        : null
    }
    ${admin && mode === 'satellite' ? html`<${TunnelSettings} />` : null}
    ${
      canAdd
        ? html`<button type="button" class="primary" onClick=${onAdd}>
            <${Icon} name="plus" />Add node
          </button>`
        : null
    }
  <//>`;
};

/**
 * The machines of this Vespiary: their load and jobs, and on each its
 * housekeeping, updates, shared files and info. New ones join with a token
 * from Add node.
 *
 * @returns {Markup} The page
 */
export const NodesPage = () => {
  const nodes = useResource(loadCluster, [], {
    events: CLUSTER_EVENTS,
    intervalMs: CLUSTER_REFRESH_MS,
  });
  const [adding, setAdding] = useState(false);
  const [dialog, setDialog] = useState(
    /** @type {{ kind: NodeDialogKind, nodeId: string } | null} */ (null)
  );
  /** @type {any[]} */
  const list = nodes.data?.nodes ?? [];
  const current = status.value;
  // Which node answers comes with the nodes, so nothing is judged before it
  // is known; a satellite takes no nodes of its own.
  const selfId = nodes.data?.selfId;
  const mode = nodes.data?.mode ?? current?.node.mode;
  const open = list.find(node => node.id === dialog?.nodeId);

  return html`<${NodesHeader}
      description=${
        current
          ? `Cluster mode: ${current.node.mode}. This dashboard is served by ${current.node.name}${current.node.leader ? ', the leader' : ''}.`
          : 'Machines in this Vespiary.'
      }
      admin=${isAdmin()}
      mode=${mode}
      onAdd=${() => setAdding(true)}
    />
    <${ErrorNotice} error=${nodes.error} retry=${nodes.reload} />
    <${Loaded}
      loading=${nodes.loading}
      skeleton=${html`<${SkeletonCard} label="Loading nodes" grid="grid node-grid" />`}
      empty=${list.length === 0}
      fallback=${html`<${Card}><${Empty} title="No nodes yet" /><//>`}
    >
      <${NodeGrid}
        nodes=${list}
        selfId=${selfId}
        open=${(
          /** @type {NodeDialogKind} */ kind,
          /** @type {string} */ nodeId
        ) => setDialog({ kind, nodeId })}
        reload=${nodes.reload}
      />
    <//>
    <${NodeDialog}
      dialog=${open && dialog ? { kind: dialog.kind, node: open } : null}
      selfId=${selfId}
      onClose=${() => setDialog(null)}
      reload=${nodes.reload}
    />
    <${AddNodeDialog} open=${adding} onClose=${() => setAdding(false)} />`;
};
