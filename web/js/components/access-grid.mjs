import { html } from '../lib/html.mjs';
import {
  heldOn,
  MODES,
  offeredBoxes,
  switchOff,
  switchOn,
} from '../lib/token-access.mjs';
import { usePrefixedId } from '../lib/use-prefixed-id.mjs';
import { Toggle } from './policy-fields.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { SwitchRow } from '../lib/token-types.d.ts' */

const GROUP_NAMES = {
  work: 'Work',
  records: 'Records',
  server: 'Server',
  careful: 'Careful',
};

/** Which groups stand side by side where there is room. */
const COLUMNS = /** @type {const} */ ([
  ['work', 'records'],
  ['server', 'careful'],
]);

const HEADS = { read: 'Read', write: 'Write' };

const OWNER_NAME = 'Everything an owner can do';

const OWNER_HINT =
  'Also approves landings, except of work you asked for. Not what needs your passkey: access for others, new tokens, Git accounts, standing approvals, new MCP servers and skills.';

/**
 * @typedef {object} Grid
 * @property {Set<string>} offered - The boxes there are switches for
 * @property {Set<string>} locked - Those that stay on
 * @property {boolean} full - Whether the owner's switch is on, which locks all
 * @property {string[]} value - The switches that are on
 * @property {(box: string, on: boolean) => void} set - Turns one on or off
 */

/**
 * @param {{ row: SwitchRow, grid: Grid }} props - The row and the grid's state
 * @returns {Markup} Its name, what it opens and its switches
 */
const Row = ({ row, grid }) => {
  const id = usePrefixedId('access');
  const everywhere = MODES.some(
    mode => grid.offered.has(`${row.id}:${mode}`) && row[mode]?.everywhere
  );

  return html`<div class="access-line">
    <div class="access-name">
      <span>${row.name}</span>
      <span class="access-help" id=${id}>
        ${row.help}${everywhere ? ' · every project' : ''}
      </span>
    </div>
    ${MODES.map(mode => {
      const box = `${row.id}:${mode}`;

      return html`<span class="access-cell" data-mode=${mode}>
        ${
          grid.offered.has(box) &&
          html`<${Toggle}
            label=${`${row.name}: ${HEADS[mode]}`}
            describedBy=${id}
            checked=${grid.full || grid.value.includes(box)}
            disabled=${grid.full || grid.locked.has(box)}
            onChange=${(/** @type {boolean} */ on) => grid.set(box, on)}
          />`
        }
      </span>`;
    })}
  </div>`;
};

/**
 * @param {{ name: string, rows: SwitchRow[], grid: Grid }} props - The group,
 * its rows and the grid's state
 * @returns {Markup} The rows under its name and the heads of its columns
 */
const Group = ({ name, rows, grid }) => {
  const id = usePrefixedId('access-group');

  return html`<div class="access-group" role="group" aria-labelledby=${id}>
    <div class="access-line access-head">
      <h3 id=${id}>${name}</h3>
      ${MODES.map(
        mode =>
          html`<span class="access-cell" data-mode=${mode} aria-hidden="true">
            ${
              rows.some(row => grid.offered.has(`${row.id}:${mode}`)) &&
              HEADS[mode]
            }
          </span>`
      )}
    </div>
    ${rows.map(row => html`<${Row} key=${row.id} row=${row} grid=${grid} />`)}
  </div>`;
};

/**
 * @param {{ checked: boolean, onChange: (on: boolean) => void }} props - The
 * switch of everything
 * @returns {Markup} It, with what it opens
 */
const OwnerSwitch = ({ checked, onChange }) => {
  const id = usePrefixedId('access-owner');

  return html`<div class="access-owner">
    <div class="access-name">
      <strong>${OWNER_NAME}</strong>
      <span class="access-help" id=${id}>${OWNER_HINT}</span>
    </div>
    <span class="access-cell">
      <${Toggle}
        label=${OWNER_NAME}
        describedBy=${id}
        checked=${checked}
        onChange=${onChange}
      />
    </span>
  </div>`;
};

/**
 * What a token may read and change, a Read and a Write switch to a row, and for
 * an owner one switch for everything. A person sees the rows they can use.
 *
 * @param {{ rows: SwitchRow[], offered: string[], value: string[], owner: boolean, onChange: (value: string[]) => void }}
 * props - The catalogue, the boxes there are to give, those on (with `owner`
 * for everything), whether everything is on offer, and what to do with a change
 * @returns {Markup} The switches
 */
export const AccessGrid = ({ rows, offered, value, owner, onChange }) => {
  const shown = new Set(offeredBoxes(rows, offered));
  const full = value.includes('owner');
  const boxes = value.filter(box => box !== 'owner');
  /** @type {Grid['set']} */
  const set = (box, on) => {
    const next = (on ? switchOn : switchOff)(rows, boxes, box);
    onChange(full ? ['owner', ...next] : next);
  };
  /** @type {Grid} */
  const grid = {
    offered: shown,
    locked: heldOn(rows, boxes),
    full,
    value: boxes,
    set,
  };
  /**
   * @param {SwitchRow['group']} group - A group
   * @returns {SwitchRow[]} Its rows with a switch to show
   */
  const rowsOf = group =>
    rows.filter(
      row =>
        row.group === group &&
        MODES.some(mode => shown.has(`${row.id}:${mode}`))
    );

  return html`<div class="access-grid">
    ${
      owner &&
      html`<${OwnerSwitch}
        checked=${full}
        onChange=${(/** @type {boolean} */ on) => onChange(on ? ['owner', ...boxes] : boxes)}
      />`
    }
    <div class="access-columns">
      ${COLUMNS.map(
        groups =>
          html`<div class="access-column">
            ${groups.map(
              group =>
                rowsOf(group).length > 0 &&
                html`<${Group}
                  key=${group}
                  name=${GROUP_NAMES[group]}
                  rows=${rowsOf(group)}
                  grid=${grid}
                />`
            )}
          </div>`
      )}
    </div>
    <p class="muted small">
      MCP clients follow these switches and your projects, and never approve.
      ${owner && ' Owner-only pages need the first switch.'}
    </p>
  </div>`;
};
