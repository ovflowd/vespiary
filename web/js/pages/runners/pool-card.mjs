import { ActionMenu } from '../../components/action-menu.mjs';
import { ActionButton } from '../../components/buttons/action-button.mjs';
import { Icon } from '../../components/icons.mjs';
import { Entry, KeyValues } from '../../components/key-values.mjs';
import { Notice } from '../../components/notice.mjs';
import { RowAction, RowActions } from '../../components/row-actions.mjs';
import { TermsStatus } from '../../components/terms.mjs';
import { Card } from '../../components/ui/card.mjs';
import { StateBadge } from '../../components/ui/state-badge.mjs';
import { Time } from '../../components/ui/time.mjs';
import { sentenceCase } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { href } from '../../lib/router.mjs';
import { removePool, runAction } from './actions.mjs';
import { kindView } from './kinds/index.mjs';
import { useSlotActions } from './selection.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { KindView, RunnerKind } from './types.d.ts' */

/**
 * What a pool is and what it last reported: the same entries for every
 * kind, with the kind's own in the middle, then what its options loosen.
 *
 * @param {{ pool: any, node?: string, kind: RunnerKind, view: KindView }} props
 * - The pool, its node's name, its kind and the kind's view
 * @returns {Markup} The key-value list and the warnings
 */
const PoolFacts = ({ pool, node, kind, view }) => {
  const status = pool.status ?? {};

  return html`<${KeyValues} small=${true}>
      <${Entry} term="Node">${node ?? 'Unknown node'}<//>
      <${Entry} term="Desired">${sentenceCase(pool.desired)}<//>
      ${view
        .facts(pool)
        .map(([term, value]) => html`<${Entry} term=${term}>${value}<//>`)}
      ${
        kind.mcp
          ? html`<${Entry} term="MCP"
              >${pool.mcpEnabled ? 'Runner role' : 'Off'}<//
            >`
          : null
      }
      <${Entry} term="Seen"><${Time} at=${pool.observedAt} /><//>
      ${
        status.lastError
          ? html`<${Entry}
              term=${view.lastErrorTerm ?? 'Last error (from the runner)'}
              ><code>${status.lastError}</code><//
            >`
          : null
      }
    <//>
    ${
      pool.warnings?.length
        ? html`<${Notice} tone="warn" title="What its options loosen">
            ${pool.warnings.map(
              (/** @type {string} */ warning) => html`<p>${warning}</p>`
            )}
          <//>`
        : null
    }`;
};

/**
 * A pool's actions: drain and restart while it runs, start otherwise, and on
 * its own page its test; in the menu configure, and stop, or remove once
 * stopped. Configuring and removing a pool are an owner's. The API refuses all
 * but removal for a kind this Vespiary does not know, so its pools offer only
 * that.
 *
 * @param {{ pool: any, kind: RunnerKind, run: (action: string) =>
 * Promise<void>, remove: () => Promise<void>, configure?: () => void,
 * onTest?: () => Promise<void> }} props - The pool, its kind and its actions
 * @returns {Markup} The button row
 */
const PoolActions = ({ pool, kind, run, remove, configure, onTest }) => {
  const label = `More actions for ${pool.name}`;
  const admin = isAdmin();
  const stopped = pool.desired === 'stopped';
  const removeButton =
    admin &&
    html`<${ActionButton} class="small ghost danger" onClick=${remove}
      ><${Icon} name="trash" />Remove<//
    >`;

  if (kind.unknown) {
    return stopped && admin
      ? html`<${RowActions}
          ><${ActionMenu} label=${label}>${removeButton}<//><//
        >`
      : html`<p class="muted small">
          This node doesn’t know the kind ${pool.kind}. Stop the pool from a
          cluster member that does, then an owner can remove it here.
        </p>`;
  }

  const running = pool.desired === 'running';
  const verb = running ? 'Drain' : 'Start';
  return html`<${RowActions}>
    ${onTest ? html`<${RowAction} label=${`Test ${pool.name}`} title="Test" icon="check" onClick=${onTest} />` : null}
    <${RowAction}
      label=${`${verb} ${pool.name}`}
      title=${verb}
      icon=${running ? 'pause' : 'play'}
      onClick=${() => run(running ? 'drain' : 'start')}
    />
    ${running && html`<${RowAction} label=${`${kind.restartLabel} ${pool.name}`} title=${kind.restartLabel} icon="refresh" onClick=${() => run('restart')} />`}
    ${
      (admin || !stopped) &&
      html`<${ActionMenu} label=${label}>
        ${
          configure &&
          admin &&
          html`<button type="button" class="small ghost" onClick=${configure}>
            <${Icon} name="settings" />Configure
          </button>`
        }
        ${
          stopped
            ? removeButton
            : html`<${ActionButton}
                class="small ghost danger"
                onClick=${() => run('stop')}
                ><${Icon} name="stop" />Stop<//
              >`
        }
      <//>`
    }
  <//>`;
};

/**
 * One pool, whatever its kind: its state, facts, actions and slots.
 *
 * @param {{ pool: any, check?: Markup, slots?: ReturnType<typeof
 * useSlotActions>, node?: string, kind: RunnerKind, reload: () =>
 * Promise<void>, page?: string, bare?: boolean, configure?: () => void,
 * onTest?: () => Promise<void>, onRemoved?: () => unknown }} props - The
 * pool, its selection controls, its node's name, its kind, a reload, the path
 * of its own page for a list to link, `bare` on that page, which names it
 * above, how to open its form (none on its page), its test, and what to do
 * once it is removed
 * @returns {Markup} The card
 */
export const PoolCard = ({
  pool,
  check,
  slots,
  node,
  kind,
  reload,
  page,
  bare,
  configure,
  onTest,
  onRemoved = reload,
}) => {
  const view = kindView(pool.kind);
  const name = page ? html`<a href=${href(page)}>${pool.name}</a>` : pool.name;

  /**
   * Runs an action, then reloads.
   *
   * @param {string} action - The action
   * @param {number} [slot] - One slot
   * @returns {Promise<void>}
   */
  const run = async (action, slot) => {
    const done = await runAction({ pool, kind }, action, slot);

    if (done) {
      await reload();
    }
  };

  /** Removes the pool, then reloads or leaves its page. */
  const remove = async () => {
    const done = await removePool({ pool, kind });

    if (done) {
      await onRemoved();
    }
  };

  return html`<div class="stack">
    <${Card}
      class="stack pool-card"
      title=${bare ? undefined : html`${check}<span>${name} (${view.label})</span>`}
      label=${pool.name}
      actions=${bare ? undefined : html`<${StateBadge} state=${pool.status?.state} startedAt=${pool.status?.startedAt} />`}
    >
      ${view.Note ? html`<${view.Note} pool=${pool} node=${node} />` : null}
      <${TermsStatus}
        item=${{ id: `runner:${pool.id}`, kind: pool.kind === 'github' ? 'github-actions' : pool.kind, acceptance: pool.acceptance }}
        reload=${reload}
      />
      <div class="stack">
        <${PoolFacts} pool=${pool} node=${node} kind=${kind} view=${view} />
        <${PoolActions}
          pool=${pool}
          kind=${kind}
          run=${run}
          remove=${remove}
          configure=${configure}
          onTest=${onTest}
        />
      </div>
    <//>
    ${pool.slots?.length > 0 && html`${slots?.bar}<${view.Units} active=${slots?.active} check=${slots?.check} pool=${pool} kind=${kind} run=${run} reload=${reload} />`}
  </div>`;
};

/** @param {Parameters<typeof PoolCard>[0]} props - Pool and its controls
 * @returns {Markup} Pool with independent slot selection across all runner kinds */
export function SelectablePool(props) {
  const slots = useSlotActions(props);
  return html`<${PoolCard} ...${props} slots=${slots} />`;
}
