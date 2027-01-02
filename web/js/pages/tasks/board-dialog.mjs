/** The form of a board: which tasks it shows and its columns. */

import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { IconButton } from '../../components/buttons/icon-button.mjs';
import { ChipsField } from '../../components/chips-field.mjs';
import {
  CancelButton,
  Modal,
  confirmAction,
  useDialogSubmit,
} from '../../components/dialog.mjs';
import { CheckField } from '../../components/fields/check-field.mjs';
import { valueOf } from '../../components/fields/field.mjs';
import { Fieldset } from '../../components/fields/fieldset.mjs';
import { FormActions } from '../../components/fields/form-actions.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { Icon } from '../../components/icons.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { usePeople } from '../../lib/people.mjs';
import { may } from '../../lib/rights.mjs';
import { GoalField } from './goal-field.mjs';
import { HELD, STATES } from './states.mjs';
import { me } from './task-rights.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @typedef {{ key: string, id?: string, name: string }} ColumnDraft */
/** @typedef {{ name: string, shared: boolean, membership: string, projects: string[], person: string, goal: string, q: string, columns: ColumnDraft[], holds: Record<string, string>, layout: string }} BoardDraft */

const COLUMNS_MAX = 12;

/** The columns a new board starts with, and what each holds. */
const FIRST = /** @type {[string, string[]][]} */ ([
  ['To do', []],
  ['In progress', ['queued', 'running', 'review', 'landing']],
  ['Needs you', ['needs-you']],
  ['Done', ['done']],
  ['Left out', ['left-out']],
]);

/**
 * @param {any[]} columns - The columns of a board, or those a new one gets
 * @returns {Pick<BoardDraft, 'columns' | 'holds'>} Their names, and the column
 * of each state
 */
const columnsOf = columns => {
  const keyed = columns.map(
    (/** @type {any} */ column, /** @type {number} */ index) => ({
      key: column.id ?? `first-${index}`,
      id: column.id,
      name: column.name,
      states: /** @type {string[]} */ (column.states),
    })
  );

  return {
    columns: keyed.map(({ key, id, name }) => ({ key, id, name })),
    holds: Object.fromEntries(
      HELD.map(state => [
        state,
        keyed.find(column => column.states.includes(state))?.key ?? '',
      ])
    ),
  };
};

/**
 * @param {any} board - The board being changed, or nothing for a new one
 * @returns {BoardDraft} What the fields start with
 */
const draftOf = board => {
  const columns = board
    ? board.columns
    : FIRST.map(([name, states]) => ({ name, states }));
  const stored = board ?? {
    name: '',
    shared: false,
    membership: 'matching',
    filter: {},
    layout: 'board',
  };
  const { name, shared, membership, layout, filter } = stored;

  return {
    name,
    shared,
    membership,
    layout,
    projects: board?.projects ?? [],
    person: filter.person ?? '',
    goal: filter.goal ?? '',
    q: filter.q ?? '',
    ...columnsOf(columns),
  };
};

/**
 * @param {BoardDraft} draft - The fields
 * @returns {Record<string, unknown>} The board as the server takes it
 */
const bodyOf = ({ columns, holds, person, goal, q, projects, ...rest }) => ({
  ...rest,
  name: rest.name.trim(),
  projects: projects.length > 0 ? projects : null,
  filter:
    rest.membership === 'matching'
      ? {
          ...(person && { person }),
          ...(goal && { goal }),
          ...(q.trim() && { q: q.trim() }),
        }
      : {},
  columns: columns.map(({ key, id, name }) => ({
    ...(id && { id }),
    name: name.trim(),
    states: HELD.filter(state => holds[state] === key),
  })),
});

/**
 * What the form opened with. The board may change while it is open, and saving
 * over that has to be refused.
 *
 * @param {any} board - The board being changed, or nothing for a new one
 * @returns {{ revision: number | undefined, draft: BoardDraft }} Its revision
 * and fields
 */
const openedWith = board => ({
  revision: board?.revision,
  draft: draftOf(board),
});

/**
 * @param {any} board - The board being changed, or nothing for a new one
 * @param {ReturnType<typeof openedWith>} opened - What the form opened with
 * @param {BoardDraft} draft - The fields
 * @returns {Promise<any>} The stored board
 */
const save = async (board, opened, draft) => {
  const body = bodyOf(draft);
  if (!board) {
    const made = await api.post('/tasks/boards', body);

    return made.board;
  }

  // A viewer gets the projects cut to what they read, and one may be deleted:
  // sent back untouched, the board would lose it or be refused.
  const { projects, ...rest } = body;
  const answer = await api.patch(`/tasks/boards/${board.id}`, {
    revision: opened.revision,
    ...rest,
    ...(draft.projects !== opened.draft.projects && { projects }),
  });

  return answer.board;
};

/**
 * @param {{ value: string, onChange: (value: string) => void }} props - The
 * person a board is narrowed to
 * @returns {Markup} The select
 */
const PersonField = ({ value, onChange }) => {
  const people = usePeople(true);
  const options = new Map([
    ['', 'Anybody'],
    ['me', 'Whoever looks'],
    ['nobody', 'Nobody, so Vespiary'],
  ]);

  for (const [id, { name }] of people ?? []) {
    options.set(id, id === me() ? `${name} (you)` : name);
  }

  if (value && !options.has(value)) {
    options.set(value, 'A person');
  }

  return html`<${SelectField}
    label="Done by"
    value=${value}
    onChange=${onChange}
    options=${[...options].map(([id, label]) => ({ value: id, label }))}
  />`;
};

/**
 * @param {{ columns: ColumnDraft[], onChange: (columns: ColumnDraft[]) => void }}
 * props - The columns, left to right, and how to change them
 * @returns {Markup} Their names, order, and how to add one
 */
const ColumnFields = ({ columns, onChange }) => {
  const [added, setAdded] = useState(0);
  /**
   * @param {number} index - A column
   * @param {number} by - One to the left or to the right
   */
  const move = (index, by) => {
    const next = [...columns];
    const [column] = next.splice(index, 1);
    next.splice(index + by, 0, /** @type {ColumnDraft} */ (column));
    onChange(next);
  };
  /**
   * @param {ColumnDraft} column - A column
   * @param {string} name - Its new name
   * @returns {void}
   */
  const rename = (column, name) =>
    onChange(columns.map(item => (item === column ? { ...item, name } : item)));
  /** Adds an empty column at the end. */
  const add = () => {
    setAdded(added + 1);
    onChange([...columns, { key: `new-${added}`, name: '' }]);
  };

  return html`<${Fieldset} legend="Columns, left to right">
    <ol class="board-columns">
      ${columns.map(
        (column, index) =>
          html`<li key=${column.key} class="control-row row" data-size="small">
            <input
              aria-label=${`Column ${index + 1}`}
              required
              maxlength="40"
              value=${column.name}
              onInput=${(/** @type {Event} */ event) => rename(column, valueOf(event))}
            />
            <${IconButton}
              label=${`Move column ${index + 1} up`}
              icon="up"
              disabled=${index === 0}
              onClick=${() => move(index, -1)}
            />
            <${IconButton}
              label=${`Move column ${index + 1} down`}
              icon="down"
              disabled=${index === columns.length - 1}
              onClick=${() => move(index, 1)}
            />
            <${IconButton}
              label=${`Remove column ${index + 1}`}
              icon="close"
              disabled=${columns.length === 1}
              onClick=${() => onChange(columns.filter(item => item !== column))}
            />
          </li>`
      )}
    </ol>
    <div class="row">
      <button
        type="button"
        class="small"
        disabled=${columns.length >= COLUMNS_MAX}
        onClick=${add}
      >
        <${Icon} name="plus" />Add column
      </button>
    </div>
  <//>`;
};

/**
 * @param {{ columns: ColumnDraft[], holds: Record<string, string>, onChange: (holds: Record<string, string>) => void }}
 * props - The columns, the column of each state, and how to change that
 * @returns {Markup} A choice of column for each state
 */
const HoldFields = ({ columns, holds, onChange }) => {
  const options = [
    { value: '', label: 'No column' },
    ...columns.map(({ key, name }, index) => ({
      value: key,
      label: name || `Column ${index + 1}`,
    })),
  ];

  return html`<${Fieldset} legend="Where work goes">
      <div class="form-grid board-holds">
        ${HELD.map(
          state =>
            html`<${SelectField}
              key=${state}
              label=${STATES[state]?.[0]}
              value=${columns.some(column => column.key === holds[state]) ? holds[state] : ''}
              onChange=${(/** @type {string} */ key) => onChange({ ...holds, [state]: key })}
              options=${options}
            />`
        )}
      </div>
    <//>
    <p class="muted small">
      A task not started, or in a state with no column, stands in the first
      column that holds nothing. Done and left-out tasks show only in a column
      that holds them.
    </p>`;
};

/**
 * @param {{ board: any, onDeleted: () => void }} props - The board, and what
 * follows
 * @returns {Markup} The button
 */
const DeleteBoard = ({ board, onDeleted }) => {
  /** @returns {Promise<void>} Once gone, or once turned down */
  const remove = async () => {
    const sure = await confirmAction({
      title: 'Delete this board?',
      body: 'Its tasks stay.',
      confirmLabel: 'Delete',
      danger: true,
    });

    if (sure) {
      await api.del(`/tasks/boards/${board.id}`);
      onDeleted();
    }
  };

  return html`<${ActionButton} class="danger" onClick=${remove}>
    Delete board
  <//>`;
};

/**
 * @param {{ draft: BoardDraft, board: any, projects: any[], change: (key: keyof BoardDraft) => (value: any) => void }}
 * props - The fields, the board being changed, the projects, and how to change
 * a field
 * @returns {Markup} What the board shows, and who sees it
 */
const ScopeFields = ({ draft, board, projects, change }) => {
  /**
   * @param {string} id - A project of the board
   * @returns {string} Its name, or the id of one that is not listed
   */
  const nameOf = id => projects.find(item => item.id === id)?.name ?? id;
  /**
   * @param {string} text - What was typed
   * @returns {{ value: string | null, note?: string }} The project it names
   */
  const parse = text => {
    const name = text.trim();
    const found = projects.find(item => item.name === name);

    if (found) {
      return { value: found.id };
    }

    return { value: null, note: name ? 'No such project' : undefined };
  };

  return html`<${SelectField}
      label="Tasks"
      value=${draft.membership}
      onChange=${change('membership')}
      options=${[
        { value: 'matching', label: 'All that match' },
        { value: 'added', label: 'Only those added by hand' },
      ]}
    />
    <${ChipsField}
      label="Projects"
      values=${draft.projects}
      onChange=${change('projects')}
      parse=${parse}
      display=${nameOf}
      name=${nameOf}
      suggestions=${projects.filter(({ id }) => !draft.projects.includes(id)).map(({ name }) => name)}
      hint=${
        draft.shared
          ? 'A shared board names its projects.'
          : 'None means every project you can read.'
      }
    />
    ${
      draft.membership === 'matching' &&
      html`<div class="form-grid">
        <${PersonField} value=${draft.person} onChange=${change('person')} />
        <${GoalField} value=${draft.goal} onChange=${change('goal')} />
        <${TextField}
          label="Words in title or text"
          value=${draft.q}
          onInput=${change('q')}
          maxlength=${200}
        />
      </div>`
    }
    ${
      may('steer') &&
      html`<${CheckField}
        label="Shared"
        hint="Everybody who can read all of its projects sees it. Sharing takes the right to steer in each."
        checked=${draft.shared}
        disabled=${Boolean(board?.shared && !board.mine)}
        onChange=${change('shared')}
      />`
    }`;
};

/**
 * @param {{ board?: any, projects: any[], onClose: () => void, onSaved: (board: any) => void, onDeleted: () => void }}
 * props - The board to change, the projects, and what follows
 * @returns {Markup} The dialog
 */
export const BoardDialog = ({
  board,
  projects,
  onClose,
  onSaved,
  onDeleted,
}) => {
  const [opened] = useState(() => openedWith(board));
  const [draft, setDraft] = useState(opened.draft);
  const submission = useDialogSubmit(() => save(board, opened, draft), onSaved);
  /**
   * @param {keyof BoardDraft} key - A field
   * @returns {(value: any) => void} Takes its new value
   */
  const change = key => value => setDraft(now => ({ ...now, [key]: value }));

  return html`<${Modal}
    open=${true}
    title=${board ? 'Edit board' : 'New board'}
    size="md"
    busy=${submission.busy}
    onClose=${onClose}
    onSubmit=${submission.onSubmit}
  >
    <${TextField}
      label="Name"
      required=${true}
      value=${draft.name}
      onInput=${change('name')}
      maxlength=${60}
      autofocus=${true}
    />
    <${SelectField}
      label="Layout"
      value=${draft.layout}
      onChange=${change('layout')}
      options=${[
        { value: 'board', label: 'Board' },
        { value: 'table', label: 'Table' },
      ]}
    />
    <${ScopeFields} ...${{ draft, board, projects, change }} />
    <${ColumnFields} columns=${draft.columns} onChange=${change('columns')} />
    <${HoldFields}
      columns=${draft.columns}
      holds=${draft.holds}
      onChange=${change('holds')}
    />
    ${submission.error && html`<p class="error" role="alert">${submission.error}</p>`}
    <${FormActions}>
      ${board && html`<${DeleteBoard} board=${board} onDeleted=${onDeleted} />`}
      <${CancelButton} onCancel=${onClose}>Cancel<//>
      <button
        type="submit"
        class="primary"
        disabled=${!draft.name.trim() || (draft.shared && draft.projects.length === 0)}
      >
        ${board ? 'Save' : 'Create board'}
      </button>
    <//>
  <//>`;
};
