import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { html } from '../../lib/html.mjs';
import { usePeople } from '../../lib/people.mjs';
import { may } from '../../lib/rights.mjs';
import { me } from './task-rights.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @typedef {{ project: string, title: string, body: string, issue: string, person: string }} Draft */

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
 * What a task says.
 *
 * @param {{ draft: Draft, change: (key: keyof Draft) => (value: string) => void, project: any, projects?: any[] }}
 * props - The fields, how to change one, the task's project, and the projects
 * to choose from for a new one
 * @returns {Markup} The fields
 */
export const TaskFields = ({ draft, change, project, projects }) =>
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
    ${may('steer', project) && html`<${WhoField} value=${draft.person} onChange=${change('person')} />`}`;
