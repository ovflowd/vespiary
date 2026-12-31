import { html } from '../../lib/html.mjs';
import { CheckField } from '../fields/check-field.mjs';
import { Fieldset } from '../fields/fieldset.mjs';
import { FormActions } from '../fields/form-actions.mjs';
import { FormLock, Locked } from '../fields/form-lock.mjs';
import { TextField } from '../fields/text-field.mjs';
import { FormFooter } from '../forms/form-footer.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof Fieldset>} */
export default {
  title: 'Forms/Fieldset',
  component: Fieldset,
  subcomponents: { FormActions, FormFooter, FormLock, Locked },
  args: { legend: 'Swarm' },
  render: args =>
    html`<form
      class="form"
      onSubmit=${(/** @type {Event} */ event) => event.preventDefault()}
    >
      <${Fieldset} ...${args}>
        <${TextField} label="Provider" value="claude" onInput=${() => {}} />
        <${TextField} label="Model" value="" onInput=${() => {}} />
        <${CheckField}
          label="Pause the swarm"
          checked=${false}
          onChange=${() => {}}
        />
      <//>
      <${FormActions}>
        <button type="button">Cancel</button>
        <button type="submit" class="primary">Save</button>
      <//>
    </form>`,
};

/** @type {StoryObj<typeof Fieldset>} */
export const Stacked = {};

/** @type {StoryObj<typeof Fieldset>} */
export const Grid = { args: { grid: true } };

/** @type {StoryObj<typeof Fieldset>} */
export const WithFooter = {
  render: args =>
    html`<form
      class="form"
      onSubmit=${(/** @type {Event} */ event) => event.preventDefault()}
    >
      <${Fieldset} ...${args}>
        <${TextField} label="Name" value="api" onInput=${() => {}} />
      <//>
      <${FormFooter}
        busy=${false}
        label="Save"
        onCancel=${() => {}}
        error="A project with this name exists."
      />
    </form>`,
};
