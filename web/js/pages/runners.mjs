import { useState } from 'preact/hooks';

import { ChecksCard } from '../components/checks-card.mjs';
import { CliCommands } from '../components/cli-commands.mjs';
import { Modal } from '../components/dialog.mjs';
import { Icon } from '../components/icons.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { Card } from '../components/ui/card.mjs';
import { Empty } from '../components/ui/empty.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { Loaded } from '../components/ui/loaded.mjs';
import { SectionHeader } from '../components/ui/section-header.mjs';
import { api } from '../lib/api.mjs';
import { checkStatus, splitFix } from '../lib/checks.mjs';
import { html } from '../lib/html.mjs';
import { useNodes } from '../lib/provider-hosts.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href, navigate } from '../lib/router.mjs';
import { useRecords } from '../lib/use-pagination.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { integrationPath } from './integrations/sections.mjs';
import { unknownKind } from './runners/kinds/index.mjs';
import { SelectablePool } from './runners/pool-card.mjs';
import { PoolForm } from './runners/pool-form.mjs';
import { usePoolActions } from './runners/selection.mjs';

/** @import { CheckItem, Markup, Resource } from '../types.d.ts' */
/** @import { RunnerKind } from './runners/types.d.ts' */

/** How often pools reload besides live events. */
const RUNNERS_REFRESH_MS = 15_000;

/**
 * A check of `runners doctor` as a row of the checks list, with its status,
 * and a command its detail names offered to copy.
 *
 * @param {{ name: string, ok: boolean, detail: string, status?: string }}
 * check - The check
 * @returns {CheckItem} The row
 */
const runnerCheck = check => ({
  key: check.name,
  name: check.name,
  status: checkStatus(check.status ?? (check.ok ? 'ok' : 'fail')),
  ...splitFix(check.detail),
});

/**
 * The results of `runners doctor` on the node serving the dashboard.
 *
 * @returns {Markup} The card
 */
const DoctorCard = () => {
  const doctor = useResource(async signal => {
    const result = await api.get('/runners/doctor', { signal });
    return { ...result, checkedAt: Date.now() };
  }, []);
  /** @type {any[]} */
  const checks = doctor.data?.checks ?? [];

  return html`<${ChecksCard}
    label="Runner checks on this node"
    checks=${checks.map(runnerCheck)}
    checkedAt=${doctor.data?.checkedAt}
    reload=${doctor.reload}
    error=${doctor.error}
    loading=${doctor.loading}
  />`;
};

/**
 * What to do before the first pool: install the slots on a node, then add
 * a pool of any kind.
 *
 * @returns {Markup} The card
 */
const NoPools = () =>
  html`<${Card}>
    <${Empty} title="No runner pools yet">
      ${
        isAdmin()
          ? html`Switch on the runners capability of a node on the
              <a href=${href('/nodes')}>Nodes</a> page, install the slots there
              as root with <code>sudo vespiary install runners</code>, then add
              a pool. Each kind has its own slots and users.`
          : 'An owner adds them.'
      }
    <//>
  <//>`;

/**
 * The pools with their slots and the kinds that can be added, kept fresh.
 *
 * @returns {Resource<any>} GET /runners
 */
export const useRunners = () =>
  useResource(signal => api.get('/runners', { signal }), [], {
    events: ['runner.updated', 'integration.terms'],
    intervalMs: RUNNERS_REFRESH_MS,
  });

/**
 * The kind of a pool, as the API describes it.
 *
 * @param {RunnerKind[]} kinds - The kinds the API lists
 * @param {string} id - The kind id
 * @returns {RunnerKind} The kind
 */
export const kindOf = (kinds, id) =>
  kinds.find(kind => kind.id === id) ?? unknownKind(id);

/**
 * The dialog that adds a pool.
 *
 * @param
 * {{ open: boolean, kinds: RunnerKind[], onClose: () => void }}
 * props - Whether it is open, the kinds to choose from, and what closes it
 * @returns {Markup} The dialog
 */
const AddPool = ({ open, kinds, onClose }) =>
  html`<${Modal}
    open=${open}
    title="Add a runner pool"
    onClose=${onClose}
    wide=${true}
  >
    ${
      open
        ? html`<${PoolForm}
            pool=${null}
            kinds=${kinds}
            onDone=${onClose}
            onCancel=${onClose}
          />`
        : null
    }
  <//>`;

/**
 * A pool is added by an owner, as it installs on a node.
 *
 * @param {{ onClick: () => void }} props - Opens the form
 * @returns {Markup | false} The button, for an owner
 */
const AddPoolButton = ({ onClick }) =>
  isAdmin() &&
  html`<button type="button" class="small primary" onClick=${onClick}>
    <${Icon} name="plus" />Add pool
  </button>`;

/**
 * Runner pools of every kind on your nodes, each slot a user of its own: the
 * Runners section of the Integrations page. What runner sessions ask for is
 * untrusted, so jobs that follow their requests wait for an approval.
 * Kind-specific parts come from each kind's view (`runners/kinds/`). GitHub
 * pools pick their credential from the git accounts in the Git section,
 * which also tests it.
 *
 * @returns {Markup} The panel
 */
export const RunnersPanel = () => {
  const runners = useRunners();
  const nodes = useNodes();
  const [adding, setAdding] = useState(false);
  /** @type {any[]} */
  const pools = runners.data?.pools ?? [];
  const { items, anchor, footer } = useRecords(pools, '', runners.loading);
  /** @type {RunnerKind[]} */
  const kinds = runners.data?.kinds ?? [];

  const bulk = usePoolActions(
    pools,
    items,
    id => kindOf(kinds, id),
    runners.reload
  );
  /** Closes the form and reloads. */
  const close = () => {
    setAdding(false);
    void runners.reload();
  };

  return html`<div class="stack">
    <${DoctorCard} />
    <${SectionHeader}
      description="Self-hosted runner pools on your nodes. Each slot runs as its own user. Jobs that act on a runner session's requests wait for your approval."
    >
      <${CliCommands}
        commands=${['vespiary runners doctor', 'sudo vespiary install runners --help']}
      />
      <${AddPoolButton} onClick=${() => setAdding(true)} />
    <//>
    <${ErrorNotice} error=${runners.error} retry=${runners.reload} />
    <${Loaded}
      loading=${runners.loading}
      skeleton=${html`<${SkeletonCard} grid="stack" count=${3} label="Loading pools" />`}
      empty=${pools.length === 0}
      fallback=${html`<${NoPools} />`}
    >
      ${anchor}${bulk.bar}
      <div class="stack">
        ${items.map(pool => {
          const page = integrationPath({ group: 'ci', ref: pool.id });

          return html`<${SelectablePool}
            key=${pool.name}
            check=${bulk.check(pool)}
            pool=${pool}
            node=${nodes?.find(node => node.id === pool.nodeId)?.name}
            kind=${kindOf(kinds, pool.kind)}
            reload=${runners.reload}
            page=${page}
            configure=${() => navigate(`${page}?tab=settings`)}
          />`;
        })}
      </div>
      ${footer}
    <//>
    <${AddPool} open=${adding} kinds=${kinds} onClose=${close} />
  </div>`;
};
