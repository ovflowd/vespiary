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
