import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { ActionMenu } from '../../components/action-menu.mjs';
import { ActionButton } from '../../components/buttons/action-button.mjs';
import { Modal } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { useMedia } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { may } from '../../lib/rights.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';
import { AddMany, addTitle } from './add-many.mjs';
import { importer, keepOnBoard, OpenTasks } from './board-add.mjs';
import { goalRights } from './goal-actions.mjs';
import { IssueDialog } from './issue-dialog.mjs';
import { useIssueSearch } from './quick-issues.mjs';
import { TaskDialog } from './task-dialog.mjs';
import { lastProject, me } from './task-rights.mjs';

/** @import { RefObject } from 'preact' */
/** @import { Markup } from '../../types.d.ts' */
/** @import { TaskFilters } from './use-tasks.mjs' */
/** @typedef {{board:any,column?:string,projects:any[],chosen:string,defaults:{person?:string,goal?:string},reload:()=>Promise<unknown>,close:()=>void}} Destination */

/**
 * @param {any} filter - Effective person and goal filters
 * @param {any[]} projects - Board projects
 * @param {any[]} goals - Goals visible in the list
 * @returns {{allowed:any[], defaults:Destination['defaults']}} Projects where the filters can be applied
 */
const destinations = (filter, projects, goals) => {
  const person = filter.person === 'me' ? me() : filter.person;
  const goal = filter.goal && filter.goal !== 'none' ? filter.goal : undefined;
  const target = goals.find(item => item.id === goal);
  const defaults = {
    ...(person && person !== 'nobody' && { person }),
    ...(goal && { goal }),
  };
  const allowed = projects.filter(
    project =>
      may('request', project) &&
      (!defaults.person || may('steer', project)) &&
      (!goal ||
        (target?.projectId === project.id && goalRights(target, project).add))
  );
  return {
    allowed: filter.person === 'me' && !person ? [] : allowed,
    defaults,
  };
};

/**
 * @param {any} board - Selected board
 * @param {any} column - Current group
 * @param {boolean} manual - Whether membership is explicit
 * @returns {false|string|undefined} False for an unavailable group, undefined for automatic placement
 */
const placeIn = (board, column, manual) => {
  if (!board) {
    return column.id === 'todo' ? undefined : false;
  }
  if (column.states.length) {
    return false;
  }
  const first = board.columns.find(
    (/** @type {any} */ item) => !item.states.length
  );
  if (!manual && first?.id === column.id) {
    return undefined;
  }
  return board.editable ? column.id : false;
};

/**
 * @param {{board:any,column:any,filters:TaskFilters,projects:any[],goals:any[],reload:()=>Promise<unknown>}} props - A group and its visible projects
 * @returns {Markup|null} Entry for groups that accept new tasks
 */
export const QuickAdd = ({
  board,
  column,
  filters,
  projects,
  goals,
  reload,
}) => {
  const [open, setOpen] = useState(false);
  const trigger = useRef(/** @type {HTMLButtonElement|null} */ (null));
  const manual = board?.membership === 'added';
  const placement = placeIn(board, column, manual);
  if (placement === false) {
    return null;
  }
  const filter = board?.filter ?? filters;
  const { allowed, defaults } = destinations(
    manual ? {} : filter,
    projects,
    goals
  );
  if (!allowed.length) {
    return null;
  }
  /** Restore focus to the row after Escape. */
  const close = () => {
    setOpen(false);
    requestAnimationFrame(() => trigger.current?.focus());
  };
  return open
    ? html`<${Editor}
        board=${board}
        projects=${allowed}
        column=${placement}
        chosen=${filters.project}
        defaults=${defaults}
        reload=${reload}
        close=${close}
      />`
    : html`<button
        ref=${trigger}
        class="small ghost quick-trigger"
        type="button"
        aria-label=${`Add task to ${column.name}`}
        onClick=${() => setOpen(true)}
      >
        <${Icon} name="plus" />Add task
      </button>`;
};

/**
 * @typedef {{dialog:string,setDialog:(name:string)=>void,lines:string,setLines:(text:string)=>void,title:string,setTitle:(title:string)=>void}} Forms
 * @typedef {Forms & {input:RefObject<HTMLInputElement|null>, manual:boolean,phone:boolean,sheet:boolean,project:any,setName:(name:string)=>void,submission:ReturnType<typeof useSubmit>,search:ReturnType<typeof useIssueSearch>,added:()=>void,importIssue:ReturnType<typeof importer>}} Entry
 */

/** @returns {Forms} Active form and the lines passed to Add many */
const useForms = () => {
  const [title, setTitle] = useState('');
  const [dialog, setDialog] = useState('');
  const [lines, setLines] = useState('');
  return { title, setTitle, dialog, setDialog, lines, setLines };
};

/**
 * @param {Destination} props - Allowed destinations and board defaults
 * @returns {Entry} State shared by the input and its dialogs
 */
const useEntry = props => {
  const { board, column, projects, chosen, defaults, reload } = props;
  const [name, setName] = useState(() => chosen || lastProject());
  const project = projects.find(item => item.name === name) ?? projects[0];
  const forms = useForms();
  const { title, setTitle, dialog, setDialog } = forms;
  const input = useRef(/** @type {HTMLInputElement|null} */ (null));
  const manual = board?.membership === 'added';
  const searching = title.startsWith('#');
  const phone = useMedia('(max-width: 48rem)');
  const sheet = phone && searching;
  useLayoutEffect(() => {
    if (!dialog && !sheet) {
      input.current?.focus();
    }
  }, [dialog, sheet]);

  const importIssue = importer(props);
  /** Clear a successful entry before returning to the row. */
  const added = () => {
    setDialog('');
    setTitle('');
    input.current?.focus();
    void reload();
  };
  const submission = useSubmit(async () => {
    if (searching) {
      if (!search.selected) {
        return;
      }
      await importIssue(project.name, search.selected);
    } else {
      const task = await addTitle(project.name, title.trim(), defaults);
      await keepOnBoard(board, task, column);
    }
    added();
  });
  const search = useIssueSearch(
    project,
    title,
    manual,
    issue =>
      void submission.run(async () => {
        await importIssue(project.name, issue);
        added();
      })
  );
  return {
    input,
    ...forms,
    manual,
    phone,
    sheet,
    project,
    setName,
    submission,
    search,
    added,
    importIssue,
  };
};

/**
 * @param {Entry} entry - Current title and dialog
 * @returns {(event:ClipboardEvent)=>void} Route multiline paste to Add many
 */
const pasteInto =
  ({ setLines, setDialog }) =>
  event => {
    const text = event.clipboardData?.getData('text/plain') ?? '';
    if (text.trim().split(/[\r\n]+/).length > 1) {
      event.preventDefault();
      setLines(text.replaceAll(/\r\n?/g, '\n'));
      setDialog('many');
    }
  };

/**
 * @param {Entry} entry - The selected project
 * @param {any[]} projects - Allowed choices
 * @returns {Markup} Project switcher
 */
const projectPicker = (
  { submission, project, setName, sheet, input },
  projects
) =>
  html`<label class="quick-project small muted"
    >in
    <select
      aria-label="Task project"
      disabled=${submission.busy}
      value=${project.name}
      onChange=${(/** @type {Event} */ event) => {
        setName(/** @type {HTMLSelectElement} */ (event.currentTarget).value);
        if (!sheet) {
          input.current?.focus();
        }
      }}
    >
      ${projects.map(item => html`<option value=${item.name}>${item.name}</option>`)}
    </select></label
  >`;

/**
 * @param {Entry} entry - The selected way to add
 * @returns {Markup} Additional actions
 */
const ways = ({ manual, setDialog, setLines, title }) => {
  const draft = title.startsWith('#') ? '' : title;
  return html`
    <${ActionMenu} label="More ways to add here" icon="plus">
      <${ActionButton} opensDialog onClick=${() => setDialog('details')}
        ><${Icon} name="edit" />Create with details<//
      >
      <${ActionButton} opensDialog onClick=${() => setDialog('issues')}
        ><${Icon} name="hash" />Add from repository<//
      >
      <${ActionButton}
        opensDialog
        onClick=${() => {
          setLines(draft);
          setDialog('many');
        }}
        ><${Icon} name="tasks" />Add many<//
      >
      ${manual && html`<${ActionButton} opensDialog onClick=${() => setDialog('existing')}><${Icon} name="plus" />Add existing tasks<//>`}
    <//>
  `;
};

/**
 * @param {Destination} props - Board and column
 * @param {Entry} entry - Current draft
 * @returns {Markup} Active form
 */
const dialogs = (
  { board, projects, column, defaults, reload },
  { dialog, setDialog, project, title, lines, added, importIssue, manual }
) => {
  const shared = {
    projects,
    chosen: project.name,
    /** @returns {void} Close without saving */
    onClose: () => setDialog(''),
  };
  const draft = title.startsWith('#') ? '' : title;
  /** Close a picker that can add several tasks before dismissal. */
  const finish = () => {
    setDialog('');
    void reload();
  };
  return html`
    ${
      dialog === 'details' &&
      html`<${TaskDialog}
        ...${shared}
        initial=${{ ...defaults, title: draft }}
        onSaved=${async (/** @type {any} */ { task }) => {
          await keepOnBoard(board, task, column);
          added();
        }}
      />`
    }
    ${dialog === 'many' && html`<${AddMany} ...${shared} ...${{ board, column, defaults }} initial=${lines} onClose=${finish} />`}
    ${dialog === 'issues' && html`<${IssueDialog} ...${shared} add=${importIssue} has=${manual ? () => false : undefined} onClose=${finish} />`}
    ${dialog === 'existing' && html`<${Modal} open title="Add existing tasks" onClose=${finish}><${OpenTasks} ...${{ board, column, projects }} /><//>`}
  `;
};

/**
 * @param {Entry} entry - Repository search state
 * @param {Markup} picker - Project switcher
 * @param {Markup|null|string} error - Submission error
 * @returns {Markup} Phone search
 */
const issueSheet = (
  { sheet, submission, title, setTitle, search },
  picker,
  error
) => html`
  ${
    sheet &&
    html`<${Modal}
      open
      title="Add from repository"
      class="quick-sheet"
      busy=${submission.busy}
      onSubmit=${submission.onSubmit}
      onClose=${() => setTitle('')}
    >
      ${picker}
      <input
        autofocus
        aria-label="Search issues"
        placeholder="Words or a number"
        maxlength="199"
        value=${title.slice(1)}
        onInput=${(/** @type {Event} */ event) => setTitle(`#${/** @type {HTMLInputElement} */ (event.currentTarget).value}`)}
        ...${search.input}
      />
      ${error}${search.results}
    <//>`
  }
`;

/**
 * @param {Destination} props - Allowed destinations and board defaults
 * @returns {Markup} A reusable input and its alternate forms
 */
const Editor = props => {
  const entry = useEntry(props);
  const { close } = props;
  const { phone, sheet, input, title, setTitle, submission, search } = entry;
  const picker = projectPicker(entry, props.projects);
  const error =
    submission.error &&
    html`<p class="error" role="alert">${submission.error}</p>`;
  return html`<div class="quick-task">
    <form
      onSubmit=${submission.onSubmit}
      onKeyDown=${(/** @type {KeyboardEvent} */ event) => {
        if (
          event.key === 'Escape' &&
          !event.defaultPrevented &&
          !submission.busy &&
          !event.isComposing
        ) {
          event.preventDefault();
          close();
        }
      }}
    >
      <div class="quick-line">
        ${ways(entry)}
        <input
          ref=${input}
          aria-label="Title, or # for an issue"
          placeholder="Title, or # for an issue"
          required
          pattern=".*\\S.*"
          maxlength="200"
          autocomplete="off"
          readonly=${submission.busy}
          value=${title}
          onInput=${(/** @type {Event} */ event) => setTitle(/** @type {HTMLInputElement} */ (event.currentTarget).value)}
          onPaste=${pasteInto(entry)}
          ...${!sheet && search.input}
        />
      </div>
      <div class="quick-hint small muted">
        ${picker} ${!phone && '· Enter adds'}
        ${phone && html`<button class="small" type="submit" disabled=${submission.busy || !title.trim()}>Add</button>`}
      </div>
      ${!sheet && error} ${!sheet && search.results}
    </form>
    ${issueSheet(entry, picker, error)} ${dialogs(props, entry)}
  </div>`;
};
