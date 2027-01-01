import { CheckField } from '../../components/fields/check-field.mjs';
import { Fieldset } from '../../components/fields/fieldset.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { html } from '../../lib/html.mjs';
import { usePeople } from '../../lib/people.mjs';
import { may } from '../../lib/rights.mjs';
import { me } from './task-rights.mjs';
import { useGoal, useGoals } from './use-goals.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @typedef {{ project: string, title: string, body: string, issue: string, person: string, goal: string, needs: string[] }} Draft */

/**
 * Who does a task: Vespiary, the viewer, or somebody of the directory for who
 * may see it.
 *
 * @param {{ value: string, onChange: (value: string) => void }} props - The
 * person chosen, empty for Vespiary
 * @returns {Markup} The select
 */
const WhoField = ({ value, onChange }) => {
  const people = usePeople(true);
  const self = me();
  const options = new Map([['', 'Vespiary, once started']]);

  if (self) {
    options.set(self, 'Me');
  }

  for (const [id, { name }] of people ?? []) {
    if (id !== self) {
      options.set(id, name);
    }
  }

  if (value && !options.has(value)) {
    options.set(value, 'A person');
  }

  return html`<${SelectField}
    label="Who does it"
    value=${value}
    onChange=${onChange}
    options=${[...options].map(([id, label]) => ({ value: id, label }))}
  />`;
};

/**
 * The tasks of the goal that a task waits for.
 *
 * @param {{ goal: string, task?: any, needs: string[], onChange: (needs: string[]) => void }}
 * props - The goal chosen, the task being changed, what it waits for, and how
 * to change that
 * @returns {Markup | false} A box for each other task
 */
const NeedsFields = ({ goal, task, needs, onChange }) => {
  const { data } = useGoal(goal);
  const inside = (data?.goal.tasks ?? []).filter(
    (/** @type {any} */ other) =>
      other.id !== task?.id &&
      (other.stage === 'open' || needs.includes(other.id))
  );
  // What it waits for stays when that leaves the goal, so it can be unchecked.
  const left = (goal === task?.goalId ? (data?.goal.elsewhere ?? []) : [])
    .filter((/** @type {any} */ other) => task.needs.includes(other.id))
    .map((/** @type {any} */ other) => ({
      ...other,
      title: `${other.title} (not in this goal)`,
    }));
  const others = [...inside, ...left];

  return (
    others.length > 0 &&
    html`<${Fieldset} legend="Waits for">
      ${others.map(
        (/** @type {any} */ other) =>
          html`<${CheckField}
            key=${other.id}
            label=${other.title}
            checked=${needs.includes(other.id)}
            onChange=${(/** @type {boolean} */ on) => onChange(on ? [...needs, other.id] : needs.filter(id => id !== other.id))}
          />`
      )}
    <//>`
  );
};

/**
 * The goal a task is part of. A started one takes the right to steer.
 *
 * @param {{ draft: Draft, change: (key: keyof Draft) => (value: any) => void, project: any, task?: any }}
 * props - The fields, how to change one, the task's project, and the task being
 * changed
 * @returns {Markup | false} The fields, once the project has a goal
 */
const GoalFields = ({ draft, change, project, task }) => {
  const { data } = useGoals(Boolean(project), project?.name ?? '');
  const steer = may('steer', project);
  const goals = (data?.goals ?? []).filter(
    (/** @type {any} */ goal) =>
      steer || goal.stage === 'draft' || goal.id === draft.goal
  );

  if (goals.length === 0) {
    return false;
  }

  /**
   * @param {string} goal - The goal chosen
   * @returns {void}
   */
  const choose = goal => {
    change('goal')(goal);
    change('needs')(goal === task?.goalId ? task.needs : []);
  };

  return html`<${SelectField}
      label="Goal"
      value=${draft.goal}
      onChange=${choose}
      options=${[
        { value: '', label: 'No goal' },
        ...goals.map((/** @type {any} */ goal) => ({
          value: goal.id,
          label: goal.title,
        })),
      ]}
    />
    ${
      draft.goal &&
      html`<${NeedsFields}
        goal=${draft.goal}
        task=${task}
        needs=${draft.needs}
        onChange=${change('needs')}
      />`
    }`;
};

/**
 * What a task says.
 *
 * @param {{ draft: Draft, change: (key: keyof Draft) => (value: any) => void, project: any, projects?: any[], task?: any }}
 * props - The fields, how to change one, the task's project, the projects to
 * choose from for a new one, and the task being changed
 * @returns {Markup} The fields
 */
export const TaskFields = ({ draft, change, project, projects, task }) =>
  html`${
      projects &&
      html`<${SelectField}
        label="Project"
        required=${true}
        value=${draft.project}
        onChange=${change('project')}
        options=${projects.map(({ name }) => ({ value: name, label: name }))}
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
      label="What should happen"
      multiline=${true}
      rows=${6}
      value=${draft.body}
      onInput=${change('body')}
      maxlength=${20_000}
      hint="Whoever works on it reads this. Leave it empty if the title says it all."
    />
    <${TextField}
      label="Issue (optional)"
      value=${draft.issue}
      onInput=${change('issue')}
      maxlength=${500}
      placeholder="#12 or its address"
    />
    <${GoalFields}
      key=${project?.id}
      draft=${draft}
      change=${change}
      project=${project}
      task=${task}
    />
    ${may('steer', project) && html`<${WhoField} value=${draft.person} onChange=${change('person')} />`}`;
