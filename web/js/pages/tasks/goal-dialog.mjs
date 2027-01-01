/** The form of a goal, and what its Start shows before it agrees. */

import { useState } from 'preact/hooks';

import {
  DialogActions,
  Modal,
  confirmAction,
  useDialogSubmit,
} from '../../components/dialog.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { Notice } from '../../components/notice.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { may } from '../../lib/rights.mjs';
import { IssueLink } from './task-meta.mjs';

/** @import { Markup } from '../../types.d.ts' */

const TEXT_MAX = 4000;

/**
 * @param {any} goal - The goal being changed, or nothing for a new one
 * @param {{ project: string, title: string, body: string }} draft - The fields
 * @returns {Promise<any>} The server's answer
 */
const write = (goal, { project, title, body }) =>
  goal
    ? api.patch(`/tasks/goals/${goal.id}`, {
        revision: goal.revision,
        title,
        body,
      })
    : api.post('/tasks/goals', { project, title, body });

/**
 * @param {any} goal - The goal being changed, or nothing for a new one
 * @param {{ project: string, title: string, body: string }} draft - The fields
 * @returns {Promise<any>} The stored goal
 */
const save = async (goal, draft) => {
  const answer = await write(goal, draft);

  return answer.goal;
};

/**
 * @param {{ goal?: any, projects: any[], chosen: string, onClose: () => void, onSaved: (goal: any) => void }}
 * props - The goal to change, the projects, the one the list shows, and what
 * follows
 * @returns {Markup} The dialog
 */
export const GoalDialog = ({ goal, projects, chosen, onClose, onSaved }) => {
  const open = projects.filter(project => may('request', project));
  const [draft, setDraft] = useState(() => ({
    project:
      open.find(({ name }) => name === chosen)?.name ?? open[0]?.name ?? '',
    title: goal?.title ?? '',
    body: goal?.body ?? '',
  }));
  const submission = useDialogSubmit(() => save(goal, draft), onSaved);
  /**
   * @param {'project' | 'title' | 'body'} key - A field
   * @returns {(value: string) => void} Takes what was typed
   */
  const change = key => value => setDraft(now => ({ ...now, [key]: value }));

  return html`<${Modal}
    open=${true}
    title=${goal ? 'Edit goal' : 'New goal'}
    size="md"
    busy=${submission.busy}
    onClose=${onClose}
    onSubmit=${submission.onSubmit}
  >
    ${
      !goal &&
      html`<${SelectField}
        label="Project"
        required=${true}
        value=${draft.project}
        onChange=${change('project')}
        options=${open.map(({ name }) => ({ value: name, label: name }))}
      />`
    }
    <${TextField}
      label="Title"
      required=${true}
      value=${draft.title}
      onInput=${change('title')}
      maxlength=${200}
      autofocus=${true}
    />
    <${TextField}
      label="What should be there at the end"
      multiline=${true}
      rows=${4}
      value=${draft.body}
      onInput=${change('body')}
      maxlength=${TEXT_MAX}
      hint=${
        goal?.stage === 'open'
          ? 'Whoever works on one of its tasks reads this. Changing it or the title pauses the goal until somebody resumes it.'
          : 'Whoever works on one of its tasks reads this.'
      }
    />
    ${submission.error && html`<p class="error" role="alert">${submission.error}</p>`}
    <${DialogActions}
      onCancel=${onClose}
      label=${goal ? 'Save' : 'Create goal'}
      disabled=${!draft.title.trim() || (!goal && !draft.project)}
    />
  <//>`;
};

/**
 * @param {{ preview: any, changed: boolean }} props - What Start agrees to, and
 * whether it was rewritten while somebody read it
 * @returns {Markup} The goal and its tasks in their order
 */
const Plan = ({ preview, changed }) =>
  html`${
      changed &&
      html`<${Notice} tone="warn" role="alert">
        This goal changed while you read it, so nothing was started. This is
        what it says now.
      <//>`
    }
    <p class="task-start-title">${preview.title}</p>
    ${preview.body && html`<p class="task-text">${preview.body}</p>`}
    <ol class="goal-plan">
      ${preview.tasks.map(
        (/** @type {any} */ task) =>
          html`<li key=${task.id}>
            <p class="task-start-title">${task.title}</p>
            ${
              task.after.length > 0 &&
              html`<p class="muted small">After ${task.after.join(', ')}</p>`
            }
            ${task.note && html`<p class="small goal-note">${task.note}</p>`}
            ${
              task.issue &&
              html`<p class="small">
                Linked: <${IssueLink} issue=${task.issue} />
              </p>`
            }
            ${task.body && html`<p class="task-text">${task.body}</p>`}
          </li>`
      )}
    </ol>
    ${
      preview.tasks.some((/** @type {any} */ task) => task.issue) &&
      html`<p class="muted small">
        Where you are an owner, the job of a task may comment on its linked
        issue and close it, as the project is set up.
      </p>`
    }
    <p class="muted small">
      Vespiary starts these tasks itself, as you, each once what it waits for
      has landed. Tasks that wait for nothing can run side by side. Start it
      only if you agree with what they say: you vouch for this text.
    </p>`;

/**
 * @param {string} id - A goal
 * @returns {Promise<any>} What its Start agrees to, as it is now
 */
const read = async id => {
  const answer = await api.get(`/tasks/goals/${id}/start`);

  return answer.preview;
};

/**
 * @param {string} id - The goal
 * @param {string} plan - What was shown of it
 * @returns {Promise<any>} Nothing once started, else what it says now
 */
const send = async (id, plan) => {
  try {
    await api.post(`/tasks/goals/${id}/start`, { plan });
  } catch (error) {
    if (/** @type {any} */ (error).status !== 409) {
      throw error;
    }

    const now = await read(id);

    if (now.plan === plan || now.refusal) {
      throw error;
    }

    return now;
  }

  return null;
};

/**
 * Starts or resumes a goal once the person agreed to what it says.
 *
 * @param {any} goal - A goal that is not running
 * @returns {Promise<boolean>} Whether it was started
 */
export const startGoalShown = async goal => {
  const resumes = goal.stage === 'paused';
  let preview = await read(goal.id);
  let changed = false;

  while (!preview.refusal) {
    const agreed = await confirmAction({
      title: resumes ? 'Resume this goal?' : 'Start this goal?',
      body: html`<${Plan} preview=${preview} changed=${changed} />`,
      confirmLabel: resumes ? 'Resume' : 'Start',
    });

    if (!agreed) {
      return false;
    }

    const rewritten = await send(goal.id, preview.plan);

    if (!rewritten) {
      return true;
    }

    preview = rewritten;
    changed = true;
  }

  throw new Error(preview.refusal);
};
