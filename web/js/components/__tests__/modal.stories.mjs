import { useState } from 'preact/hooks';
import { expect, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { DialogActions, Modal } from '../dialog.mjs';
import { TextField } from '../fields.mjs';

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

/**
 * Waits for the modal to open: it opens in an effect after the render, and
 * axe would otherwise check a closed, hidden dialog.
 *
 * @param {{ canvasElement: HTMLElement }} context - The story's root
 * @returns {Promise<void>} Settles once the dialog is open
 */
const opened = async ({ canvasElement }) => {
  await waitFor(() =>
    expect(canvasElement.querySelector('dialog')?.open).toBe(true)
  );
};

/** @type {Meta<typeof Modal>} */
export default {
  title: 'Overlays/Modal',
  component: Modal,
  subcomponents: { DialogActions },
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
