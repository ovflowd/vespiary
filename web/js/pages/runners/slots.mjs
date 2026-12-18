import { ActionButton } from '../../components/buttons.mjs';
import { Icon } from '../../components/icons.mjs';
import { ActionsCell } from '../../components/row-actions.mjs';
import {
  ACTIONS_COLUMN,
  DataTable,
  StateBadge,
  Time,
} from '../../components/ui.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { UnitsProps } from './types.d.ts' */

/**
 * A word with its first letter in upper case, for headings.
 *
 * @param {string} word - The word
 * @returns {string} The word
 */
export const capitalized = word =>
  `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`;

/**
 * A slot's drain or enable button: drain while it takes work, enable
 * otherwise.
 *
 * @param {{ slot: any, run: UnitsProps['run'] }} props - The slot and how to
 * run an action
 * @returns {Markup} The button
 */
export const DrainButton = ({ slot, run }) =>
  slot.desired === 'running'
    ? html`<${ActionButton} class="small" onClick=${() => run('drain', slot.n)}
        ><${Icon} name="pause" />Drain<//
      >`
    : html`<${ActionButton} class="small" onClick=${() => run('start', slot.n)}
        ><${Icon} name="play" />Enable<//
      >`;

/**
 * The slots of a pool, each with drain or enable, and a stop while it holds
 * live work. Kinds without a table of their own use it; for a kind this
 * Vespiary does not know, whose actions the API refuses, it lists the slots
 * only.
 *
 * @param {UnitsProps} props - The pool, its kind and how to run an action
 * @returns {Markup} The table
 */
export const SlotTable = ({ pool, kind, run }) =>
  html`<${DataTable}
    caption=${`${capitalized(kind.unit)}s of ${pool.name}`}
    columns=${[
      capitalized(kind.unit),
      'State',
      'Desired',
      'Runner',
      'Seen',
      ...(kind.unknown ? [] : [ACTIONS_COLUMN]),
    ]}
  >
    ${(pool.slots ?? []).map(
      (/** @type {any} */ slot) =>
        html`<tr>
          <td>${slot.n}</td>
          <td><${StateBadge} state=${slot.status?.state} /></td>
          <td>${slot.desired}</td>
          <td><code>${slot.status?.runnerId ?? ''}</code></td>
          <td><${Time} at=${slot.observedAt} /></td>
          ${
            kind.unknown
              ? null
              : html`<${ActionsCell}>
                  <${DrainButton} slot=${slot} run=${run} />
                  ${
                    kind.liveStates.includes(slot.status?.state)
                      ? html`<${ActionButton}
                          class="small danger"
                          onClick=${() => run('stop', slot.n)}
                          ><${Icon} name="stop" />End ${kind.work}<//
                        >`
                      : null
                  }
                <//>`
          }
        </tr>`
    )}
  <//>`;
