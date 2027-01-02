import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { CheckField } from '../../components/fields/check-field.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { Icon } from '../../components/icons.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { usePrefixedId } from '../../lib/use-prefixed-id.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';
import { SORTS, WORK_STATES } from './states.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { useWritten } from './boards.mjs' */
/** @typedef {{close:()=>void,show:(page:string)=>void,page:string,id:string}} Panel */

/**
 * @param {{label:string,icon:string,text?:boolean,children:(panel:Panel)=>Markup}} props - Trigger and contents
 * @returns {Markup} A native popover with a fresh draft on each opening
 */
export const BoardPopover = ({ label, icon, text, children }) => {
  const id = usePrefixedId('board-options');
  const ref = useRef(/** @type {HTMLElement|null} */ (null));
  const [page, show] = useState('');
  useLayoutEffect(() => {
    if (page) {
      const first = ref.current?.querySelector(
        'input,button:not(:disabled),select'
      );
      if (first instanceof HTMLElement) {
        first.focus();
      }
    }
  }, [page]);
  /** @returns {void} Close the panel */
  const close = () => ref.current?.hidePopover();
  return html`<button
      type="button"
      class=${text ? 'ghost small' : 'ghost small icon'}
      aria-label=${label}
      popovertarget=${id}
    >
      <${Icon}
        name=${icon}
      />${text && html`<span class="tab-bar-text">${label}</span>`}
    </button>
    <div
      id=${id}
      ref=${ref}
      popover="auto"
      role=${page === 'delete' ? 'alertdialog' : 'dialog'}
      aria-label=${label}
      aria-labelledby=${page === 'delete' ? `${id}-question` : undefined}
      class="board-options"
      onKeyDown=${(/** @type {KeyboardEvent} */ event) => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.stopPropagation();
          event.preventDefault();
          close();
        }
      }}
      onBeforeToggle=${(/** @type {ToggleEvent} */ event) => show(event.newState === 'open' ? 'main' : '')}
    >
      ${page && children({ page, show, close, id })}
    </div>`;
};

/**
 * @param {{label:string,icon:string,action:()=>unknown,disabled?:boolean}} props - Menu entry
 * @returns {Markup} A command with its icon
 */
export const Entry = ({ label, icon, action, disabled }) =>
  html`<${ActionButton}
    class=${icon === 'trash' ? 'ghost danger' : 'ghost'}
    onClick=${action}
    disabled=${disabled}
    ><${Icon} name=${icon} />${label}<//
  > `;

/**
 * @param {{id:string,title:string,note:string,remove:()=>Promise<void>,close:()=>void}} props - Consequences and decision
 * @returns {Markup} A question with cancel first for keyboard users
 */
export const DeleteQuestion = ({ id, title, note, remove, close }) =>
  html`<strong id=${`${id}-question`}>${title}</strong><span>${note}</span>
    <div class="row">
      <button type="button" onClick=${close}>Cancel</button
      ><${ActionButton} class="danger solid" onClick=${remove}>Delete<//>
    </div>`;

const layouts = [
  { value: 'board', label: 'Board' },
  { value: 'table', label: 'Table' },
];

/**
 * @param {{initial?:string,column?:boolean,create?:boolean,save:(name:string,layout:string)=>Promise<void>,close:()=>void}} props - Name editor
 * @returns {Markup} The name and, for new boards, layout
 */
export const NameForm = ({ initial = '', column, create, save, close }) => {
  const [name, setName] = useState(initial);
  const [layout, setLayout] = useState('board');
  const submission = useSubmit(() => save(name.trim(), layout), {
    onSuccess: close,
  });
  const title = initial ? 'Rename' : 'Add column';
  const submit = initial ? 'Save' : 'Add column';
  return html`<form onSubmit=${submission.onSubmit}>
    <strong>${create ? 'New board' : title}</strong>
    <${TextField}
      label="Name"
      required
      pattern=".*\\S.*"
      maxlength=${column ? 40 : 60}
      value=${name}
      onInput=${setName}
    />
    ${create && html`<${SelectField} label="Layout" value=${layout} options=${layouts} onChange=${setLayout} />`}
    ${submission.error && html`<span role="alert" class="error">${submission.error}</span>`}
    <div class="row">
      <button type="button" onClick=${close}>Cancel</button>
      <button
        type="submit"
        class="primary"
        disabled=${submission.busy || !name.trim()}
      >
        ${create ? 'Create board' : submit}
      </button>
    </div>
  </form>`;
};

/**
 * @param {ReturnType<typeof useWritten>} written - Board list
 * @param {any} fields - New board settings
 */
const createBoard = async (written, fields) => {
  const result = await api.post('/tasks/boards', fields);
  await written.reloadBoards();
  written.open(result.board);
};

/**
 * @param {{written:ReturnType<typeof useWritten>}} props - The board list
 * @returns {Markup} Creation beside the tabs
 */
export const NewBoard = ({ written }) =>
  html`<${BoardPopover} label="New board" icon="plus" text
    >${(/** @type {Panel} */ { close }) =>
      html`<${NameForm}
        create
        close=${close}
        save=${(/** @type {string} */ name, /** @type {string} */ layout) =>
          createBoard(written, {
            name,
            layout,
            columns: [
              { name: 'To do', states: [] },
              {
                name: 'In progress',
                states: WORK_STATES,
              },
              { name: 'Needs you', states: ['needs-you'] },
              { name: 'Done', states: ['done'] },
              { name: 'Left out', states: ['left-out'] },
            ],
          })}
      />`}<//
  >`;

/**
 * @param {{written:ReturnType<typeof useWritten>,panel:Panel}} props - Current board and panel
 * @returns {Markup} Local display options and permitted edits
 */
export const BoardMenu = ({ written, panel: { page, show, close, id } }) => {
  const [board] = useState(written.board);
  const { name } = board;
  if (page === 'rename') {
    return html`<${NameForm}
      initial=${name}
      close=${close}
      save=${(/** @type {string} */ value) => board.patch({ name: value })}
    />`;
  }
  if (page === 'delete') {
    /** Delete only the view. */
    const remove = async () => {
      await api.del(`/tasks/boards/${board.id}`);
      close();
      written.open(null);
      await written.reloadBoards();
    };
    return html`<${DeleteQuestion}
      id=${id}
      title="Delete this board?"
      note="Its tasks stay."
      remove=${remove}
      close=${close}
    />`;
  }
  return html`<${MenuEntries}
    written=${written}
    panel=${{ show, close, page, id }}
  />`;
};

/**
 * @param {{written:ReturnType<typeof useWritten>,panel:Panel}} props - Current board
 * @returns {Markup} Display and editing commands
 */
const MenuEntries = ({ written, panel: { show, close } }) => {
  const { board, setDialog } = written;
  const { name, layout, projects, columns, filter, editable, membership } =
    board;
  /** A copy starts private with its own column ids. */
  const duplicate = async () => {
    await createBoard(written, {
      name: `Copy of ${name}`.slice(0, 60),
      layout,
      projects,
      filter,
      columns: columns.map((/** @type {any} */ item) => ({
        name: item.name,
        states: item.states,
      })),
    });
    close();
  };
  return html`${editable && html`<${SelectField} label="Layout" options=${layouts} value=${layout} onChange=${(/** @type {string} */ value) => board.changeLayout(value)} />`}
    <${SelectField}
      label="Sort"
      options=${SORTS}
      value=${board.sort}
      onChange=${board.setSort}
    />
    <details>
      <summary>Fields</summary>
      ${['State', 'Project', 'Goal', 'Person', 'Issue', 'Jobs'].map(field => html`<${CheckField} label=${field} checked=${!board.hidden.includes(field)} onChange=${() => board.toggle(field)} />`)}
    </details>
    ${
      editable &&
      html`<hr />
        ${
          membership === 'added' &&
          html`<${Entry}
            label="Add to board"
            icon="plus"
            action=${() => {
              close();
              setDialog('add');
            }}
          />`
        }
        <${Entry} label="Rename" icon="edit" action=${() => show('rename')} />
        ${membership !== 'added' && html`<${Entry} label="Duplicate" icon="copy" action=${duplicate} />`}
        <${Entry}
          label="Delete board"
          icon="trash"
          action=${() => show('delete')}
        /> `
    } `;
};
