import { ActionButton } from '../../components/buttons/action-button.mjs';
import { Icon } from '../../components/icons.mjs';
import { ActionsCell } from '../../components/row-actions.mjs';
import { RowCards } from '../../components/row-cards.mjs';
import {
  ACTIONS_COLUMN,
  SELECT_COLUMN,
} from '../../components/ui/data-table.mjs';
import { StateBadge } from '../../components/ui/state-badge.mjs';
import { Time } from '../../components/ui/time.mjs';
import { DASH, sentenceCase } from '../../lib/format.mjs';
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
 * A slot's number, with what it is where no column title says so.
 *
 * @param {{ unit: string, n: number }} props - e.g. `slot`, and its number
 * @returns {Markup} The first cell of its row
 */
export const UnitCell = ({ unit, n }) =>
  html`<th scope="row">
    <span class="card-only">${capitalized(unit)} </span>${n}
  </th>`;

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
export const SlotTable = props => {
  const { pool, kind, run } = props;
  return html`<${RowCards}
    card
    caption=${`${capitalized(kind.unit)}s of ${pool.name}`}
    columns=${[
      props.active ? SELECT_COLUMN : null,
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
          ${props.active && html`<td class="select-cell">${props.check?.(slot)}</td>`}
          <${UnitCell} unit=${kind.unit} n=${slot.n} />
          <td class="row-state">
            <${StateBadge}
              state=${slot.status?.state}
              startedAt=${slot.status?.startedAt}
            />
          </td>
          <td data-label="Desired">${sentenceCase(slot.desired ?? DASH)}</td>
          <td data-label="Runner">
            ${slot.status?.runnerId ? html`<code>${slot.status.runnerId}</code>` : DASH}
          </td>
          <td data-label="Seen"><${Time} at=${slot.observedAt} /></td>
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
};
