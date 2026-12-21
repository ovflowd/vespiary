import { useState } from 'preact/hooks';
import { expect, userEvent, waitFor, within } from 'storybook/test';

import { useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { CancelButton, ConfirmHost, DialogActions, Modal } from '../dialog.mjs';
import { FormLock, TextField } from '../fields.mjs';
import { FormFooter } from '../forms/form-footer.mjs';
import { MarkdownField } from '../markdown-field.mjs';
import { opened } from './opened.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * A modal opened by a button, open from the start.
 *
 * @param {any} props - The modal's props, without `open` and `onClose`
 * @returns {any} The button and the modal
 */
const Opener = props => {
  const [open, setOpen] = useState(true);

  return html`<button type="button" onClick=${() => setOpen(true)}>Open</button>
    <${Modal} ...${props} open=${open} onClose=${() => setOpen(false)} />`;
};

/** @type {Meta<typeof Modal>} */
export default {
  title: 'Overlays/Modal',
  component: Modal,
  subcomponents: { CancelButton, DialogActions },
  args: {
    title: 'Edit the project',
    children: html`<p>Projects are the repositories agents work in.</p>`,
  },
  render: args => html`<${Opener} ...${args} />`,
  play: opened,
};

/** @type {StoryObj<typeof Modal>} */
export const Plain = {};

/** @type {StoryObj<typeof Modal>} */
export const Form = {
  args: {
    title: 'Add a project',
    onSubmit: () => {},
    children: html`<${TextField}
        label="Name"
        value="api"
        onInput=${() => {}}
        required=${true}
      />
      <${DialogActions} onCancel=${() => {}} label="Add" />`,
  },
};

/**
 * A nested form that owns its own submit state, as the enqueue form does.
 * @param {{ save: () => Promise<void> }} props - The save action
 * @returns {any} The form
 */
const NestedForm = ({ save }) => {
  const form = useSubmit(save);

  return html`<form onSubmit=${form.onSubmit}>
    <${FormLock} busy=${form.busy}>
      <button type="submit">Save</button>
    <//>
  </form>`;
};

/** @type {PromiseWithResolvers<void>} */
let nestedSave = Promise.withResolvers();

/** @type {StoryObj<typeof Modal>} */
export const CloseDuringNestedSave = {
  beforeEach: () => {
    nestedSave = Promise.withResolvers();
    return () => nestedSave.resolve();
  },
  render: args =>
    html`<${Opener} ...${args}>
      <${NestedForm} save=${() => nestedSave.promise} />
    <//>`,
  play: async context => {
    await opened(context);
    const canvas = within(context.canvasElement);
    const close = canvas.getByRole('button', { name: 'Close' });
    const save = canvas.getByRole('button', { name: 'Save' });
    await expect(close).toBeEnabled();
    await userEvent.click(save);
    await expect(save).toBeDisabled();
    await expect(close).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    await expect(canvas.getByRole('dialog')).toBeVisible();
    nestedSave.resolve();
    await waitFor(() => expect(close).toBeEnabled());
    await userEvent.click(close);
    await expect(canvas.queryByRole('dialog')).toBeNull();
  },
};

/** @type {StoryObj<typeof Modal>} */
export const Wide = {
  args: {
    wide: true,
    title: 'Pick the group',
    children: html`<p>
      The bot lists the groups it is in. Pick the one the orchestrator answers
      in.
    </p>`,
  },
};

/**
 * Content that remembers something, as the Add node dialog remembers the
 * token it just created.
 *
 * @returns {any} The button and what it revealed
 */
const Remembers = () => {
  const [secret, setSecret] = useState('');

  return html`<button type="button" onClick=${() => setSecret('vsp_node_x')}>
      Reveal
    </button>
    <output>${secret}</output>`;
};

/**
 * A modal opened by a button whose content is made on every render, as a
 * page makes it.
 *
 * @param {any} props - The modal's props, without `open`, `onClose` and
 * `children`
 * @returns {any} The button and the modal
 */
const RememberingOpener = props => {
  const [open, setOpen] = useState(true);

  return html`<button type="button" onClick=${() => setOpen(true)}>Open</button>
    <${Modal} ...${props} open=${open} onClose=${() => setOpen(false)}>
      <${Remembers} />
    <//>`;
};

/**
 * Closing the modal drops its content, so whatever the content held (a token
 * shown once) is gone when it opens again.
 *
 * @type {StoryObj<typeof Modal>}
 */
export const ForgetsItsContentOnClose = {
  args: { title: 'Add a node' },
  render: args => html`<${RememberingOpener} ...${args} />`,
  play: async context => {
    const { canvasElement } = context;
    await opened(context);
    /** @param {string} selector - What to find in the open dialog */
    const find = selector =>
      /** @type {HTMLElement} */ (
        canvasElement.querySelector(`dialog ${selector}`)
      );
    find('button:not([aria-label])').click();
    await waitFor(() => expect(find('output').textContent).toBe('vsp_node_x'));
    // Reopened only after the dialog's close event, as a person would: one
    // still queued would close the new dialog again.
    const dialog = /** @type {HTMLDialogElement} */ (
      canvasElement.querySelector('dialog')
    );
    const closed = new Promise(resolve =>
      dialog.addEventListener('close', resolve, { once: true })
    );
    find('button[aria-label="Close"]').click();
    await closed;
    /** @type {HTMLElement} */ (
      canvasElement.querySelector('button:not(dialog button)')
    ).click();
    await opened(context);
    expect(find('output').textContent).toBe('');
  },
};

/** @type {StoryObj<typeof Modal>} */
export const ExtraLarge = {
  args: { size: 'xl' },
  play: async ({ canvas }) => {
    const dialog = await canvas.findByRole('dialog');
    await expect(dialog).toHaveAttribute('data-size', 'xl');
    await userEvent.click(canvas.getByRole('button', { name: 'Fullscreen' }));
    await expect(dialog).toHaveAttribute('data-size', 'fullscreen');
    await userEvent.click(
      canvas.getByRole('button', { name: 'Exit fullscreen' })
    );
    await expect(dialog).toHaveAttribute('data-size', 'xl');
  },
};

/** @param {{footer:boolean}} props - Use the nested form footer */
const DocumentModal = ({ footer }) => {
  const [open, setOpen] = useState(true);
  const [value, setValue] = useState('');
  /** Close the editor. */
  const close = () => setOpen(false);
  return html`<${Modal} open=${open} title="Document" onClose=${close}>
      <${MarkdownField} label="Draft" value=${value} onInput=${setValue} />
      ${footer ? html`<${FormFooter} busy=${false} label="Save" error=${null} onCancel=${close} />` : html`<${DialogActions} label="Save" onCancel=${close} />`} <//
    ><${ConfirmHost} />`;
};

/** @param {boolean} footer - Use FormFooter
 * @returns {StoryObj<typeof Modal>} A dirty editor */
const guardedCancel = footer => ({
  render: () => html`<${DocumentModal} footer=${footer} />`,
  play: async ({ canvas }) => {
    const draft = canvas.getByRole('textbox');
    await userEvent.type(draft, 'Draft');
    for (const name of ['Keep editing', 'Discard']) {
      await userEvent.click(canvas.getByRole('button', { name: 'Cancel' }));
      const choice = await canvas.findByRole('button', { name });
      await userEvent.click(choice);
      if (name === 'Keep editing') {
        await expect(draft).toHaveValue('Draft');
      }
    }
    await waitFor(() => expect(draft).not.toBeInTheDocument());
  },
});
export const GuardDialogActions = guardedCancel(false);
export const GuardFormFooter = guardedCancel(true);
