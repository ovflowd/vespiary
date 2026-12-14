import { useMemo } from 'preact/hooks';

import { ActionButton } from '../components/buttons.mjs';
import { LineChart } from '../components/chart.mjs';
import { confirmAction } from '../components/dialog.mjs';
import { NodeCard } from '../components/node-card.mjs';
import {
  Card,
  Empty,
  ErrorNotice,
  Loaded,
  PageHeader,
} from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { CLUSTER_EVENTS } from '../lib/constants.mjs';
import { pct } from '../lib/format.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { loadCluster } from '../lib/node-stats.mjs';
import { status } from '../lib/status.mjs';
import { toast } from '../lib/toast.mjs';
import { JanitorCard } from './nodes/janitor-card.mjs';

/** @import { Markup } from '../types.d.ts' */

const HOUR_MS = 3_600_000;

/** How often the CPU history reloads. */
const HISTORY_REFRESH_MS = 30_000;

/** How often the cluster reloads besides live events. */
const CLUSTER_REFRESH_MS = 15_000;

/**
 * A sparkline of a node's CPU over the last hour.
 *
 * @param {{ nodeId: string }} props - The node
 * @returns {Markup} The chart, or a note until there are samples
 */
const CpuHistory = ({ nodeId }) => {
  const since = useMemo(() => Date.now() - HOUR_MS, [nodeId]);
  const samples = useResource(
    signal =>
      api.get(
        `/nodes/${encodeURIComponent(nodeId)}/samples?since=${since}&limit=720`,
        { signal }
      ),
    [nodeId, since],
    { intervalMs: HISTORY_REFRESH_MS }
  );
  /** @type {any[]} */
  const points = samples.data?.samples ?? [];
  if (points.length < 2) {
    return html`<p class="muted small">
      CPU history appears after a few samples.
    </p>`;
  }

  const last = points.at(-1);

  return html`<${LineChart}
    x=${points.map(point => point.at)}
    series=${[{ label: 'CPU %', values: points.map(point => point.cpuPct) }]}
    summary=${`CPU over the last hour, now ${pct(last?.cpuPct)}`}
    height=${70}
    spark=${true}
    min=${0}
    max=${100}
  />`;
};

/**
 * Drains a node (after a confirmation) or takes it back into service.
 *
 * @param {any} node - The node
 * @returns {Promise<boolean>} False when the user backed out
 */
const toggleDrain = async node => {
  const id = encodeURIComponent(node.id);
  if (node.draining) {
    await api.post(`/nodes/${id}/undrain`, {});
    toast(`${node.name} takes jobs again.`, 'ok');

    return true;
  }

  const ok = await confirmAction({
    title: `Drain ${node.name}?`,
    body: 'It finishes the jobs it is running and takes no new ones until you undrain it.',
    confirmLabel: 'Drain',
  });
  if (ok) {
    await api.post(`/nodes/${id}/drain`, {});
    toast(`${node.name} is draining.`, 'ok');
  }

  return ok;
};

/**
 * Removes a node after a typed confirmation.
 *
 * @param {any} node - The node
 * @returns {Promise<boolean>} False when the user backed out
 */
const removeNode = async node => {
  const ok = await confirmAction({
    title: `Remove ${node.name}?`,
    body: 'Only for nodes that are gone for good. A node that is still running registers itself again.',
    confirmLabel: 'Remove node',
    danger: true,
    typed: node.name,
  });
  if (ok) {
    await api.del(`/nodes/${encodeURIComponent(node.id)}`);
    toast(`${node.name} removed.`, 'ok');
  }

  return ok;
};

/**
 * Drain and remove buttons of a node; the node serving the dashboard cannot be
 * removed.
 *
 * @param {{ node: any, self: boolean, reload: () => Promise<void> }} props
 * - The node, whether it serves the dashboard, and a reload
 * @returns {Markup} The button row
 */
const NodeControls = ({ node, self, reload }) => {
  /** @param {(node: any) => Promise<boolean>} action - What to do with the node */
  const run = async action => {
    const done = await action(node);
    if (done) {
      await reload();
    }
  };

  return html`<div class="row end">
    <${ActionButton} class="small" onClick=${() => run(toggleDrain)}
      >${node.draining ? 'Undrain' : 'Drain'}<//
    >
    ${self ? null : html`<${ActionButton} class="small danger" onClick=${() => run(removeNode)}>Remove<//>`}
  </div>`;
};

/**
 * How to join a satellite node.
 *
 * @returns {Markup} The card
 */
const AddNodeCard = () =>
  html`<${Card} title="Add a node">
    <p>
      Satellite workers join this node over HTTPS with a
      <code>node</code> token:
    </p>
    <ol class="guide">
      <li>
        Create a token with role <code>node</code> under Security → API tokens
        (or <code>vespiary tokens create --role node</code>).
      </li>
      <li>
        On the new machine:
        <code
          >vespiary init --join ${window.location.origin} --token
          ${'<token>'}</code
        >
      </li>
    </ol>
    <p class="muted small">
      For failover of the orchestrator, run members against a shared PostgreSQL
      instead (see the cluster docs).
    </p>
  <//>`;

/**
 * The machines of this Vespiary, their load and jobs, and disk cleanup.
 *
 * @returns {Markup} The page
 */
export const NodesPage = () => {
  const nodes = useResource(loadCluster, [], {
    events: CLUSTER_EVENTS,
    intervalMs: CLUSTER_REFRESH_MS,
  });
  const list = nodes.data?.nodes ?? [];
  const current = status.value;

  return html`<${PageHeader}
      title="Nodes"
      description=${
        current
          ? `Cluster mode: ${current.node.mode}. This dashboard is served by ${current.node.name}${current.node.leader ? ', the leader' : ''}.`
          : 'Machines in this Vespiary.'
      }
    />
    <${ErrorNotice} error=${nodes.error} retry=${nodes.reload} />
    <${Loaded}
      loading=${nodes.loading}
      empty=${list.length === 0}
      fallback=${html`<${Card}><${Empty} title="No nodes registered" /><//>`}
    >
      <div class="grid">
        ${list.map(
          node =>
            html`<${NodeCard} node=${node}>
              <${CpuHistory} nodeId=${node.id} />
              <${NodeControls}
                node=${node}
                self=${node.id === current?.node.id}
                reload=${nodes.reload}
              />
            <//>`
        )}
      </div>
    <//>
    <${JanitorCard} nodeName=${current?.node.name} />
    <${AddNodeCard} />`;
};
