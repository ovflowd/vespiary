import { html } from '../../lib/html.mjs';
import { Notice } from '../notice.mjs';
import { ErrorNotice } from '../ui/error-notice.mjs';
import { FormError } from '../ui/form-error.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof Notice>} */
export default {
  title: 'Feedback/Notice',
  component: Notice,
  subcomponents: { ErrorNotice, FormError },
  args: { tone: 'info', title: 'Set up Telegram' },
  render: args =>
    html`<${Notice} ...${args}>
      <p>Create a bot with BotFather and paste its token below.</p>
    <//>`,
};

/** @type {StoryObj<typeof Notice>} */
export const Info = {};

/** @type {StoryObj<typeof Notice>} */
export const Ok = {
  args: { tone: 'ok', title: 'Paired', role: 'status' },
};

/** @type {StoryObj<typeof Notice>} */
export const Warning = {
  args: { tone: 'warn', title: 'Branch not pushed', role: 'status' },
};

/** @type {StoryObj<typeof Notice>} */
export const Danger = {
  args: { tone: 'danger', title: 'Last error', role: 'alert' },
};

/** @type {StoryObj<typeof Notice>} */
export const WithoutTitle = {
  args: { title: undefined, tone: 'warn' },
};

/** @type {StoryObj<typeof Notice>} */
export const LoadError = {
  render: () =>
    html`<${ErrorNotice}
      error=${new Error('The daemon did not answer.')}
      retry=${() => {}}
    />`,
};

/** @type {StoryObj<typeof Notice>} */
export const FormErrorMessage = {
  render: () =>
    html`<${FormError} message="A project with this name exists." />`,
};
