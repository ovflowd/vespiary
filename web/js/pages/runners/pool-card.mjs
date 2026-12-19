import { ActionButton } from '../../components/buttons.mjs';
import { Icon } from '../../components/icons.mjs';
import { Entry, KeyValues } from '../../components/key-values.mjs';
import { Notice } from '../../components/notice.mjs';
import { RowActions } from '../../components/row-actions.mjs';
import { TermsStatus } from '../../components/terms.mjs';
import { Card, StateBadge, Time } from '../../components/ui.mjs';
import { html } from '../../lib/html.mjs';
import { removePool, runAction } from './actions.mjs';
import { kindView } from './kinds/index.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { KindView, RunnerKind } from './types.d.ts' */

/**
 * What a pool is and what it last reported: the same entries for every
 * kind, with the kind's own in the middle, then what its options loosen.
 *
 * @param {{ pool: any, kind: RunnerKind, view: KindView }} props - The pool,
 * its kind and the kind's view
 * @returns {Markup} The key-value list and the warnings
 */
const PoolFacts = ({ pool, kind, view }) => {
  const status = pool.status ?? {};

  return html`<${KeyValues} small=${true}>
      <${Entry} term="Node">${pool.nodeId}<//>
      <${Entry} term="Desired">${pool.desired}<//>
      ${view
        .facts(pool)
        .map(([term, value]) => html`<${Entry} term=${term}>${value}<//>`)}
      ${
        kind.mcp
          ? html`<${Entry} term="MCP"
              >${pool.mcpEnabled ? 'runner role' : 'off'}<//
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
 * A pool's actions: drain and restart while it runs, start otherwise; stop,
 * or remove once stopped; and configure. The API refuses all but removal
 * for a kind this Vespiary does not know, so its pools offer only that.
 *
 * @param {{ pool: any, kind: RunnerKind, run: (action: string) =>
 * Promise<void>, remove: () => Promise<void>, configure: () => void }}
 * props - The pool, its kind and its actions
 * @returns {Markup} The button row
 */
const PoolActions = ({ pool, kind, run, remove, configure }) => {
  const removeButton = html`<${ActionButton}
    class="small danger"
    onClick=${remove}
    ><${Icon} name="trash" />Remove<//
  >`;

  if (kind.unknown) {
    return pool.desired === 'stopped'
      ? html`<${RowActions}>${removeButton}<//>`
      : html`<p class="muted small">
          This node doesn’t know the kind ${pool.kind}. Stop the pool from a
          cluster member that does, then remove it here.
        </p>`;
  }

  return html`<${RowActions}>
    <button type="button" class="small" onClick=${configure}>
      <${Icon} name="settings" />Configure
    </button>
    ${
      pool.desired === 'running'
        ? html`<${ActionButton} class="small" onClick=${() => run('drain')}
              ><${Icon} name="pause" />Drain<//
            ><${ActionButton} class="small" onClick=${() => run('restart')}
              ><${Icon} name="refresh" />${kind.restartLabel}<//
            >`
        : html`<${ActionButton}
            class="small primary"
            onClick=${() => run('start')}
            ><${Icon} name="play" />Start<//
          >`
    }
    ${
      pool.desired === 'stopped'
        ? removeButton
        : html`<${ActionButton}
            class="small danger"
            onClick=${() => run('stop')}
            ><${Icon} name="stop" />Stop<//
          >`
    }
  <//>`;
};

/**
 * One pool, whatever its kind: its state, facts, actions, slots and what
 * its kind adds below them.
 *
 * @param {{ pool: any, kind: RunnerKind, reload: () => Promise<void>,
 * configure: (pool: any) => void }} props - The pool, its kind, a reload
 * and how to open its form
 * @returns {Markup} The card
 */
export const PoolCard = ({ pool, kind, reload, configure }) => {
  const view = kindView(pool.kind);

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

  /** Removes the pool, then reloads. */
  const remove = async () => {
    const done = await removePool({ pool, kind });

    if (done) {
      await reload();
    }
  };

  return html`<${Card}
    title=${`${pool.name} (${view.label})`}
    actions=${html`<${StateBadge} state=${pool.status?.state} />`}
  >
    ${view.Note ? html`<${view.Note} pool=${pool} />` : null}
    <${TermsStatus}
      item=${{ id: `runner:${pool.id}`, kind: pool.kind === 'github' ? 'github-actions' : pool.kind, acceptance: pool.acceptance }}
      reload=${reload}
    />
    <${PoolFacts} pool=${pool} kind=${kind} view=${view} />
    <${PoolActions}
      pool=${pool}
      kind=${kind}
      run=${run}
      remove=${remove}
      configure=${() => configure(pool)}
    />
    <${view.Units} pool=${pool} kind=${kind} run=${run} reload=${reload} />
    ${view.Extra ? html`<${view.Extra} pool=${pool} />` : null}
  <//>`;
};
