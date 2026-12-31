import { useState } from 'preact/hooks';

import {
  DialogActions,
  Modal,
  useDialogSubmit,
} from '../../components/dialog.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { may } from '../../lib/rights.mjs';
import { TaskFields } from './task-fields.mjs';
import { taskRights } from './task-rights.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { Draft } from './task-fields.mjs' */

/**
 * @param {any} task - The task being changed, or nothing for a new one
 * @param {any[]} projects - The projects to add to
 * @param {string} chosen - The project the list is filtered to
 * @returns {Draft} What the fields start with
 */
const draftOf = (task, projects, chosen) => {
  if (task) {
    return {
      project: task.projectId,
      title: task.title,
      body: task.body,
      issue: task.issue?.url ?? '',
      person: task.personId ?? '',
    };
  }

  const first = projects.find(({ name }) => name === chosen) ?? projects[0];

  return {
    project: first?.name ?? '',
    title: '',
    body: '',
    issue: '',
    person: '',
  };
};

/**
 * Writes a new task, or what changed of one.
 *
 * @param {any} task - The task being changed, or nothing for a new one
 * @param {Draft} draft - The fields
 * @returns {Promise<unknown>} Once stored
 */
const save = (task, draft) => {
  const { project, title, body, issue, person } = draft;

  if (!task) {
    return api.post('/tasks/planned', {
      project,
      title,
      body,
      ...(issue.trim() && { issue: issue.trim() }),
      ...(person && { person }),
    });
  }

  return api.patch(`/tasks/planned/${task.id}`, {
    revision: task.revision,
    title,
    body,
    ...(issue.trim() !== (task.issue?.url ?? '') && {
      issue: issue.trim() || null,
    }),
    ...(person !== (task.personId ?? '') && { person: person || null }),
  });
};

/**
 * The form of a task.
 *
 * @param {{ task?: any, projects: any[], chosen: string, onClose: () => void, onSaved: () => void }}
 * props - The task to change, the projects, the one the list shows, and what
 * follows
 * @returns {Markup} The dialog
 */
const TaskForm = ({ task, projects, chosen, onClose, onSaved }) => {
  const open = projects.filter(project => may('request', project));
  const [draft, setDraft] = useState(() => draftOf(task, open, chosen));
  const submission = useDialogSubmit(() => save(task, draft), onSaved);
  const project = projects.find(
    ({ id, name }) => id === task?.projectId || name === draft.project
  );
  /**
   * @param {keyof Draft} key - A field
   * @returns {(value: string) => void} Takes what was typed
   */
  const change = key => value => setDraft(now => ({ ...now, [key]: value }));

  return html`<${Modal}
    open=${true}
    title=${task ? 'Edit task' : 'Add task'}
    size="md"
    busy=${submission.busy}
    onClose=${onClose}
    onSubmit=${submission.onSubmit}
  >
    <${TaskFields}
      draft=${draft}
      change=${change}
      project=${project}
      projects=${task ? undefined : open}
    />
    ${submission.error && html`<p class="error" role="alert">${submission.error}</p>`}
    <${DialogActions}
      onCancel=${onClose}
      label=${task ? 'Save' : 'Add task'}
      disabled=${!draft.title.trim() || !draft.project}
    />
  <//>`;
};

/**
 * One task: its form for whoever may change it, else what it says.
 *
 * @param {{ task?: any, projects: any[], chosen: string, onClose: () => void, onSaved: () => void }}
 * props - The task, or nothing to add one, and the form's needs
 * @returns {Markup} The dialog
 */
export const TaskDialog = props => {
  const { task, projects, onClose } = props;
  const project = projects.find(({ id }) => id === task?.projectId);

  if (!task || taskRights(task, project).edit) {
    return html`<${TaskForm} ...${props} />`;
  }

  return html`<${Modal}
    open=${true}
    title=${task.title}
    size="md"
    onClose=${onClose}
  >
    <p class="task-text">${task.body || 'This task has no text.'}</p>
  <//>`;
};
