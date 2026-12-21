import { useState } from 'preact/hooks';

import { ChecksCard } from '../components/checks-card.mjs';
import { CliCommands } from '../components/cli-commands.mjs';
import { Modal } from '../components/dialog.mjs';
import { Icon } from '../components/icons.mjs';
import { useRecords } from '../components/pagination.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import {
  Card,
  Empty,
  ErrorNotice,
  Loaded,
  SectionHeader,
} from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { checkStatus, splitFix } from '../lib/checks.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { unknownKind } from './runners/kinds/index.mjs';
import { PoolCard } from './runners/pool-card.mjs';
import { PoolForm } from './runners/pool-form.mjs';

/** @import { CheckItem, Markup } from '../types.d.ts' */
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
    commands=${['vespiary runners doctor']}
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
 * @param {{ add: () => void }} props - Opens the add form
 * @returns {Markup} The card
 */
const NoPools = ({ add }) =>
  html`<${Card}>
    <${Empty} title="No runner pools yet">
      <p>
        Switch on the runners capability of a node on the Nodes page, install
        the slots there as root, then add a pool. Each kind has its own slots
        and users.
      </p>
      <div class="row">
        <button type="button" class="primary" onClick=${add}>
          <${Icon} name="plus" />Add pool
        </button>
        <${CliCommands} commands=${['sudo vespiary install runners --help']} />
      </div>
    <//>
  <//>`;

/**
 * The add or configure dialog of a pool.
 *
 * @param {{ form: { pool: any } | null, kinds: RunnerKind[], close: () =>
 * void }} props - Which pool it is for (null to add one), the kinds and how
 * to close it
 * @returns {Markup} The dialog
 */
const PoolDialog = ({ form, kinds, close }) =>
  html`<${Modal}
    open=${form !== null}
    title=${form?.pool ? `Configure ${form.pool.name}` : 'Add a runner pool'}
    onClose=${close}
    wide=${true}
  >
    ${
      form
        ? html`<${PoolForm} pool=${form.pool} kinds=${kinds} onDone=${close} />`
        : null
    }
  <//>`;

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
  const runners = useResource(signal => api.get('/runners', { signal }), [], {
    events: ['runner.updated', 'integration.terms'],
    intervalMs: RUNNERS_REFRESH_MS,
  });
  const [form, setForm] = useState(/** @type {{ pool: any } | null} */ (null));
  /** @type {any[]} */
  const pools = runners.data?.pools ?? [];
  const { items, anchor, footer } = useRecords(pools, '', runners.loading);
  /** @type {RunnerKind[]} */
  const kinds = runners.data?.kinds ?? [];

  /**
   * The kind of a pool, as the API describes it.
   *
   * @param {string} id - The kind id
   * @returns {RunnerKind} The kind
   */
  const kindOf = id => kinds.find(kind => kind.id === id) ?? unknownKind(id);

  /** Closes the form and reloads. */
  const close = () => {
    setForm(null);
    void runners.reload();
  };

  return html`<div class="stack">
    <${SectionHeader}
      description="Self-hosted runner pools on your nodes. Each slot runs as its own user. Jobs that act on a runner session's requests wait for your approval."
    >
      <button
        type="button"
        class="primary"
        onClick=${() => setForm({ pool: null })}
      >
        <${Icon} name="plus" />Add pool
      </button>
    <//>
    <${ErrorNotice} error=${runners.error} retry=${runners.reload} />
    <${Loaded}
      loading=${runners.loading}
      skeleton=${html`<${SkeletonCard} grid="stack" count=${3} label="Loading pools" />`}
      empty=${pools.length === 0}
      fallback=${html`<${NoPools} add=${() => setForm({ pool: null })} />`}
    >
      ${anchor}
      <div class="stack">
        ${items.map(
          pool =>
            html`<${PoolCard}
              pool=${pool}
              kind=${kindOf(pool.kind)}
              reload=${runners.reload}
              configure=${(/** @type {any} */ target) =>
                setForm({ pool: target })}
            />`
        )}
      </div>
      ${footer}
    <//>
    <${DoctorCard} />
    <${PoolDialog} form=${form} kinds=${kinds} close=${close} />
  </div>`;
};
