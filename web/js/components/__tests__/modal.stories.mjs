import { useState } from 'preact/hooks';
import { expect, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';
import { CancelButton, ConfirmHost, DialogActions, Modal } from '../dialog.mjs';
import { FormLock } from '../fields/form-lock.mjs';
import { TextField } from '../fields/text-field.mjs';
import { FormFooter } from '../forms/form-footer.mjs';
import { MarkdownField } from '../markdown-field.mjs';
import { opened } from './opened.mjs';

/** @import { VNode } from 'preact' */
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
 * @param {{ title: string, children: any, onSubmit?: () => void, unmounts?: boolean }} props - A dialog and whether it leaves the page when it closes
 * @returns {VNode} Markup for the from button, or no content when hidden.
 */
const FromButton = ({ unmounts, ...props }) => {
  const [open, setOpen] = useState(false);
  const modal = html`<${Modal}
    ...${props}
    open=${open}
    onClose=${() => setOpen(false)}
  />`;
  return html`<button type="button" onClick=${() => setOpen(true)}>Open</button>
    ${open || !unmounts ? modal : null}`;
};

/**
 * Opens a dialog with Enter and closes it again.
 *
 * @param {any} canvas - The story's queries
 * @param {(dialog: HTMLElement) => HTMLElement} start - Where it should start
 * @returns {Promise<void>} Settles once focus is back on the button
 */
const startsAndReturns = async (canvas, start) => {
  const opener = canvas.getByRole('button', { name: 'Open' });
  opener.focus();
  for (const close of ['{Escape}', 'x']) {
    await userEvent.keyboard('{Enter}');
    const dialog = await canvas.findByRole('dialog');
    await expect(start(dialog)).toHaveFocus();
    // Opening a dialog is no reason to explain one of its buttons.
    await expect(canvas.queryByRole('tooltip')).toBeNull();
    if (close === 'x') {
      await userEvent.click(
        within(dialog).getByRole('button', { name: 'Close' })
      );
      opener.focus();
    } else {
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    }
    await waitFor(() => expect(dialog).not.toBeVisible());
    await waitFor(() => expect(opener).toHaveFocus());
  }
};

/**
 * A form starts in its first field and gives focus back when it closes, also
 * when it leaves the page then.
 *
 * @type {StoryObj<typeof Modal>}
 */
export const StartsInAForm = {
  args: Form.args,
  render: args => html`<${FromButton} ...${args} unmounts />`,
  play: ({ canvas }) =>
    startsAndReturns(canvas, dialog => within(dialog).getByRole('textbox')),
};

/**
 * A dialog that only shows something starts on its title.
 *
 * @type {StoryObj<typeof Modal>}
 */
export const StartsOnItsTitle = {
  render: args => html`<${FromButton} ...${args} />`,
  play: ({ canvas }) =>
    startsAndReturns(canvas, dialog => within(dialog).getByRole('heading')),
};

/**
 * A long word or a wide child stays inside the dialog.
 *
 * @type {StoryObj<typeof Modal>}
 */
export const WideContent = {
  args: {
    children: html`<p>${'unbroken'.repeat(20)}</p>
      <button type="button">
        Use these settings for every project of this Vespiary from now on
      </button>`,
  },
  play: async context => {
    await opened(context);
    const dialog = await context.canvas.findByRole('dialog');
    await expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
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
    /**
     * @param {string} selector - What to find in the open dialog
     * @returns {HTMLElement} The matching element inside the current dialog.
     */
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
    if (matchMedia('(max-width: 600px)').matches) {
      // It fills a phone already.
      await expect(
        canvas.queryByRole('button', { name: 'Fullscreen' })
      ).toBeNull();
      return;
    }
    await userEvent.click(canvas.getByRole('button', { name: 'Fullscreen' }));
    await expect(dialog).toHaveAttribute('data-size', 'fullscreen');
    await userEvent.click(
      canvas.getByRole('button', { name: 'Exit fullscreen' })
    );
    await expect(dialog).toHaveAttribute('data-size', 'xl');
  },
};

/**
 * @param {{footer:boolean}} props - Use the nested form footer
 * @returns {VNode} Markup for “Document”, or no content when hidden.
 */
const DocumentModal = ({ footer }) => {
  const [open, setOpen] = useState(true);
  const [value, setValue] = useState('');
  /**
   * Close the editor.
   * @returns {void} No return value.
   */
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
    for (const name of ['Cancel', 'Discard']) {
      await userEvent.click(canvas.getByRole('button', { name: 'Cancel' }));
      const question = await canvas.findByRole('alertdialog');
      const choice = within(question).getByRole('button', { name });
      await userEvent.click(choice);
      if (name === 'Cancel') {
        await expect(draft).toHaveValue('Draft');
      }
    }
    await waitFor(() => expect(draft).not.toBeInTheDocument());
  },
});
export const GuardDialogActions = guardedCancel(false);
export const GuardFormFooter = guardedCancel(true);
