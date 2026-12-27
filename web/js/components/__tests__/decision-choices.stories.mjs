import { expect, fn, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ChoiceForm, ChooseButton } from '../decision-choices.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const detail = {
  context: 'The release is ready.',
  options: [
    {
      label: 'Answer in note',
      consequence: 'Return your instructions to the orchestrator.',
    },
    { label: 'Defer', consequence: 'Leave the item parked.' },
  ],
  default: 'Defer',
};

/** @type {Meta<typeof ChoiceForm>} */
export default {
  title: 'Data/DecisionChoices',
  component: ChoiceForm,
  subcomponents: { ChooseButton },
  args: { detail, quoted: false, choose: fn(async () => {}), write: fn() },
  render: args => html`<${ChoiceForm} ...${args} />`,
};

/** The note is the answer, so Continue goes to writing it.
 * @type {StoryObj<typeof ChoiceForm>} */
export const NoteRequired = {
  play: async ({ canvas, args }) => {
    await userEvent.click(
      canvas.getByRole('radio', { name: 'Answer in note' })
    );
    await expect(canvas.queryByRole('textbox')).toBeNull();
    await userEvent.click(canvas.getByRole('button', { name: 'Continue' }));
    await expect(args.write).toHaveBeenCalledWith(detail.options[0]);
    await expect(args.choose).not.toHaveBeenCalled();
  },
};

/** @type {StoryObj<typeof ChoiceForm>} */
export const WithOrWithoutNote = {
  play: async ({ canvas, args }) => {
    await userEvent.click(canvas.getByRole('radio', { name: 'Defer' }));
    await userEvent.click(canvas.getByRole('button', { name: 'Continue' }));
    await expect(args.choose).toHaveBeenCalledWith(detail.options[1]);
    await userEvent.click(
      canvas.getByRole('button', { name: 'More ways to continue' })
    );
    await userEvent.click(
      canvas.getByRole('button', { name: 'Continue with a note' })
    );
    await expect(args.write).toHaveBeenCalledWith(detail.options[1]);
  },
};

/** Somebody else has to approve this person's own landing.
 * @type {StoryObj<typeof ChoiceForm>} */
export const OnlyQuestions = {
  args: {
    landingDenied: 'You queued this work, so another person has to approve it.',
    detail: {
      ...detail,
      options: [
        {
          label: 'Ask',
          consequence: 'Ask for details.',
          action: { type: 'request_clarification' },
        },
        { label: 'Keep parked', consequence: 'Decide later.' },
      ],
    },
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByRole('radio', { name: 'Ask' })).toBeEnabled();
    await expect(
      canvas.getByRole('radio', { name: 'Keep parked' })
    ).toBeDisabled();
  },
};
