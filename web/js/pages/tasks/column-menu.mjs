import { useState } from 'preact/hooks';

import { CheckField } from '../../components/fields/check-field.mjs';
import { html } from '../../lib/html.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';
import {
  BoardPopover,
  DeleteQuestion,
  Entry,
  NameForm,
} from './board-menu.mjs';
import { HELD, STATES } from './states.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { Panel } from './board-menu.mjs' */
/** @typedef {{id:string,name:string,states:string[]}} Column */

/**
 * @param {Column} current - Removed column
 * @param {Column[]} rest - Remaining destinations
 * @returns {string} Where its tasks will appear
 */
const destination = (current, rest) => {
  const free = rest.find(item => !item.states.length);
  const closed = current.states.some(state =>
    ['done', 'left-out'].includes(state)
  );
  const open =
    !current.states.length ||
    current.states.some(state => !['done', 'left-out'].includes(state));
  const note = free
    ? `Open tasks go to “${free.name}” unless already placed in another free column.`
    : 'Open tasks will have no column.';
  return [
    open && note,
    closed && 'Finished and left-out tasks from this column leave the board.',
  ]
    .filter(Boolean)
    .join(' ');
};
/**
 * @param {{board:any,column?:Column,panel:Panel}} props - Snapshot at opening
 * @returns {Markup} Edits against that revision
 */
const Options = ({ board, column, panel: { page, show, close, id } }) => {
  const [opened] = useState(board);
  const columns = /** @type {Column[]} */ (opened.columns);
  const index = columns.findIndex(item => item.id === column?.id);
  const current = columns[index];
  /** @param {any[]} next - Ordered columns */
  const save = async next => {
    await opened.patch({ columns: next });
    close();
  };
  if (!current || page === 'rename') {
    return html`<${NameForm}
      column
      initial=${current?.name}
      close=${close}
      save=${(/** @type {string} */ name) => save(current ? columns.map(item => (item === current ? { ...item, name } : item)) : [...columns, { name, states: [] }])}
    />`;
  }
  if (page === 'delete') {
    const rest = columns.filter(item => item !== current);
    return html`<${DeleteQuestion}
      id=${id}
      title=${`Delete “${current.name}”?`}
      note=${destination(current, rest)}
      remove=${() => save(rest)}
      close=${close}
    />`;
  }
  /** @param {number} by - One position in either direction
   * @returns {Promise<void>} Once reordered */
  const move = by =>
    save(columns.toSpliced(index, 1).toSpliced(index + by, 0, current));
  return html`<${Entry}
      label="Rename"
      icon="edit"
      action=${() => show('rename')}
    />
    <${WorkStates} current=${current} columns=${columns} save=${save} />
    <hr />
    <${Entry}
      label="Move left"
      icon="left"
      disabled=${!index}
      action=${() => move(-1)}
    />
    <${Entry}
      label="Move right"
      icon="right"
      disabled=${index === columns.length - 1}
      action=${() => move(1)}
    />
    <hr />
    <${Entry}
      label="Delete column"
      icon="trash"
      disabled=${columns.length === 1}
      action=${() => show('delete')}
    /> `;
};

/**
 * @param {{board:any,column?:Column}} props - A column, or the plus at the end
 * @returns {Markup} Its menu
 */
export const ColumnMenu = ({ board, column }) =>
  board?.editable &&
  (column || board.columns.length < 12) &&
  html`<${BoardPopover}
    label=${column ? `Options for ${column.name}` : 'Add column'}
    icon=${column ? 'more' : 'plus'}
    >${(/** @type {Panel} */ panel) => html`<${Options} board=${board} column=${column} panel=${panel} />`}<//
  >`;

/**
 * @param {{current:Column,columns:Column[],save:(columns:Column[])=>Promise<void>}} props - Exclusive state assignments
 * @returns {Markup} The states this column holds
 */
const WorkStates = ({ current, columns, save }) => {
  const [states, setStates] = useState(current.states);
  const submission = useSubmit(() =>
    save(
      columns.map(item => ({
        ...item,
        states:
          item === current
            ? states
            : item.states.filter(state => !states.includes(state)),
      }))
    )
  );
  return html` <details>
    <summary>Work states</summary>
    <form onSubmit=${submission.onSubmit}>
      <span class="muted small">Checking a state moves it here.</span>
      ${HELD.map(state => html`<${CheckField} label=${STATES[state]?.[0]} checked=${states.includes(state)} onChange=${(/** @type {boolean} */ checked) => setStates(checked ? [...states, state] : states.filter(value => value !== state))} />`)}
      ${submission.error && html`<span class="error" role="alert">${submission.error}</span>`}
      <button type="submit" disabled=${submission.busy}>Save</button>
    </form>
  </details>`;
};
