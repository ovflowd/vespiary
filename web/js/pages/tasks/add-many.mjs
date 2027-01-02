import { useState } from 'preact/hooks';

import {
  DialogActions,
  Modal,
  useDialogSubmit,
} from '../../components/dialog.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { keepOnBoard } from './board-add.mjs';
import { rememberProject } from './task-rights.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @param {string} project - Selected project
 * @param {string} title - A single title
 * @param {{goal?:string,person?:string}} [defaults] - Filters to carry over
 * @returns {Promise<any>} Task ready for placement
 */
export const addTitle = async (project, title, defaults) => {
  const { task } = await api.post('/tasks/planned', {
    project,
    title,
    body: '',
    ...defaults,
  });
  rememberProject(project);
  return task;
};

/**
 * @param {{projects:any[],chosen:string,board:any,column?:string,initial?:string,defaults?:{goal?:string,person?:string},onClose:()=>void}} props - Writable projects and destination
 * @returns {Markup} A line per new task
 */
export const AddMany = props => {
  const {
    projects,
    chosen,
    board,
    column,
    initial = '',
    defaults,
    onClose,
  } = props;
  const [project, setProject] = useState(
    projects.find(item => item.name === chosen)?.name ?? projects[0]?.name
  );
  const [text, setText] = useState(initial);
  const titles = text
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
  /** @returns {Promise<void>} Keep only unsaved titles after a partial failure */
  const save = async () => {
    for (const [index, title] of titles.entries()) {
      const task = await addTitle(project, title, defaults);
      setText(titles.slice(index + 1).join('\n'));
      await keepOnBoard(board, task, column);
    }
  };
  const submission = useDialogSubmit(save, onClose);
  return html`<${Modal}
    open
    title="Add many"
    busy=${submission.busy}
    onClose=${onClose}
    onSubmit=${submission.onSubmit}
  >
    <${SelectField}
      label="Project"
      value=${project}
      disabled=${submission.busy}
      onChange=${setProject}
      options=${projects.map(({ name }) => ({ value: name, label: name }))}
    />
    <${TextField}
      label="Task titles"
      hint="One title per line, up to 200 characters each."
      multiline
      required
      disabled=${submission.busy}
      value=${text}
      onInput=${setText}
    />
    ${submission.error && html`<p class="error" role="alert">${submission.error}</p>`}
    <${DialogActions}
      onCancel=${onClose}
      label="Add tasks"
      disabled=${!titles.length || titles.some(title => title.length > 200) || !project}
    />
  <//> `;
};
