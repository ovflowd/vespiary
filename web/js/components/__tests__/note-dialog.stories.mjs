import { useState } from 'preact/hooks';
import { expect, fn, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { NoteDialog } from '../note-dialog.mjs';

/** @import { VNode } from 'preact' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @param {Parameters<typeof NoteDialog>[0]} args - Dialog props
 * @returns {VNode} The dialog with a draft of its own */
const Example = args => {
  const [note, setNote] = useState(args.note);
  return html`<${NoteDialog} ...${args} note=${note} onInput=${setNote} />`;
};

/** @type {Meta<typeof NoteDialog>} */
export default {
  title: 'Overlays/NoteDialog',
  component: NoteDialog,
  render: args => html`<${Example} ...${args} />`,
  args: {
    title: 'Answer in note',
    note: '',
    onSubmit: fn(),
    onClose: fn(),
  },
};

/** A blank note cannot be sent.
 * @type {StoryObj<typeof NoteDialog>} */
export const Blank = {
  play: async ({ canvas, args }) => {
    const send = canvas.getByRole('button', { name: 'Continue' });
    await expect(send).toBeDisabled();
    const note = canvas.getByRole('textbox', { name: 'Note' });
    await userEvent.type(note, '  ');
    await expect(send).toBeDisabled();
    await userEvent.type(note, 'Monday.');
    await userEvent.click(send);
    await expect(args.onSubmit).toHaveBeenCalled();
  },
};
