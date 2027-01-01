import { useState } from 'preact/hooks';
import { expect, userEvent, waitFor, within } from 'storybook/test';

import { addDays, tomorrow } from '../../lib/calendar.mjs';
import { html } from '../../lib/html.mjs';
import { DatePicker } from '../date-picker.mjs';
import { DialogActions, Modal } from '../dialog.mjs';
import { DateField } from '../fields/date-field.mjs';
import { FormActions } from '../fields/form-actions.mjs';
import { SelectField } from '../fields/select-field.mjs';
import { TextField } from '../fields/text-field.mjs';
import styles from './story-layout.module.css';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { DateFieldProps } from '../fields/types.d.ts' */

/**
 * A date field that keeps its day, in a form that keeps what it was sent.
 *
 * @param {DateFieldProps} props - The field's props; `value` is the start
 * @returns {any} The form
 */
const InForm = props => {
  const [value, setValue] = useState(props.value);
  const [sent, setSent] = useState('');
  /** @param {SubmitEvent} event - The form's submit */
  const submit = event => {
    event.preventDefault();
    const form = /** @type {HTMLFormElement} */ (event.currentTarget);
    const fields = /** @type {any} */ (new FormData(form));
    setSent(new URLSearchParams(fields).toString());
  };

  return html`<form class=${styles.narrowFrame} onSubmit=${submit}>
    <div class="stack">
      <${DateField} ...${props} value=${value} onInput=${setValue} />
      <${FormActions}>
        <button type="submit" class="primary">Create</button>
      <//>
      <output aria-label="Sent">${sent}</output>
    </div>
  </form>`;
};

/** @type {Meta<typeof DateField>} */
export default {
  title: 'Forms/DateField',
  component: DateField,
  subcomponents: { DatePicker },
  args: {
    label: 'Ends on',
    name: 'endsOn',
    value: '2099-03-18',
    min: '2099-03-05',
    locale: 'en-GB',
    required: true,
    onInput: () => {},
  },
  render: args => html`<${InForm} ...${args} />`,
};

/**
 * The parts of a rendered field.
 *
 * @param {HTMLElement} root - The story
 * @returns {{ input: HTMLInputElement, toggle: HTMLElement, picker: HTMLElement, screen: ReturnType<typeof within> }} The input, the
 * calendar button, the calendar and queries inside it
 */
const parts = root => {
  const picker = /** @type {HTMLElement} */ (
    root.querySelector('.date-picker')
  );
  return {
    input: /** @type {HTMLInputElement} */ (
      root.querySelector('input[type="date"]')
    ),
    toggle: /** @type {HTMLElement} */ (
      root.querySelector('.date-field-toggle')
    ),
    picker,
    screen: within(picker),
  };
};

/**
 * Opens the calendar and waits for it.
 *
 * @param {HTMLElement} root - The story
 * @returns {Promise<ReturnType<typeof parts>>} The parts
 */
const open = async root => {
  const found = parts(root);
  await userEvent.click(found.toggle);
  await expect(found.picker.matches(':popover-open')).toBe(true);
  return found;
};

/** @returns {string} The day the keyboard is on */
const focused = () =>
  /** @type {HTMLElement} */ (document.activeElement).dataset.date ?? '';

/**
 * Whether a message under the input shows.
 *
 * @param {HTMLElement} root - The story
 * @param {string} name - Which of them
 * @returns {boolean} True when the style sheet shows it
 */
const shows = (root, name) =>
  root.querySelector(`.date-field-${name}`)?.checkVisibility() ?? false;

/** @type {StoryObj<typeof DateField>} */
export const Closed = {
  play: async ({ canvasElement: root }) => {
    const { input, toggle, picker } = parts(root);
    await expect(input).toBeRequired();
    await expect(input).toHaveAccessibleName('Ends on');
    await expect(input).toHaveAttribute('min', '2099-03-05');
    await expect(picker.checkVisibility()).toBe(false);
    await expect(toggle).toHaveAccessibleName(
      'Change date, Wednesday, 18 March 2099'
    );
    await expect(toggle).toHaveAttribute('popovertarget', picker.id);
    await expect(shows(root, 'incomplete')).toBe(false);
    await expect(shows(root, 'range')).toBe(false);
  },
};

/** @type {StoryObj<typeof DateField>} */
export const Open = {
  play: async ({ canvasElement: root }) => {
    const { screen } = await open(root);
    await expect(focused()).toBe('2099-03-18');
    await expect(screen.getByRole('grid')).toHaveAccessibleName('March 2099');
    const days = screen.getAllByRole('columnheader');
    await expect(days[0]).toHaveAccessibleName('Monday');
    await expect(days[6]).toHaveAccessibleName('Sunday');
    await expect(
      screen.getByRole('button', { name: 'Wednesday, 4 March 2099' })
    ).toBeDisabled();
    await expect(
      screen.getByRole('button', { name: 'Thursday, 5 March 2099' })
    ).toBeEnabled();
    const chosen = screen.getByRole('button', {
      name: 'Wednesday, 18 March 2099',
    });
    await expect(chosen.closest('td')).toHaveAttribute('aria-selected', 'true');
    await expect(
      screen.getByRole('button', { name: 'Previous month' })
    ).toHaveAttribute('aria-disabled', 'true');
  },
};

/** @type {StoryObj<typeof DateField>} */
export const Picking = {
  play: async ({ canvasElement: root }) => {
    const { input, toggle, picker, screen } = await open(root);
    await userEvent.click(
      screen.getByRole('button', { name: 'Friday, 27 March 2099' })
    );
    await expect(picker.matches(':popover-open')).toBe(false);
    await expect(input).toHaveValue('2099-03-27');
    await expect(toggle).toHaveAccessibleName(
      'Change date, Friday, 27 March 2099'
    );
    await waitFor(() => expect(toggle).toHaveFocus());

    await userEvent.click(within(root).getByRole('button', { name: 'Create' }));
    await expect(within(root).getByLabelText('Sent')).toHaveTextContent(
      'endsOn=2099-03-27'
    );
  },
};

/** @type {StoryObj<typeof DateField>} */
export const Keyboard = {
  play: async ({ canvasElement: root }) => {
    const { input, toggle, picker, screen } = parts(root);
    toggle.focus();
    await userEvent.keyboard('{Enter}');
    await expect(picker.matches(':popover-open')).toBe(true);
    await expect(focused()).toBe('2099-03-18');

    for (const [key, day] of [
      ['{ArrowRight}', '2099-03-19'],
      ['{ArrowDown}', '2099-03-26'],
      ['{ArrowLeft}', '2099-03-25'],
      ['{ArrowUp}', '2099-03-18'],
      // Weeks start on Monday in this locale.
      ['{Home}', '2099-03-16'],
      ['{End}', '2099-03-22'],
      ['{PageDown}', '2099-04-22'],
      ['{PageUp}', '2099-03-22'],
      ['{Shift>}{PageDown}{/Shift}', '2100-03-22'],
      ['{Shift>}{PageUp}{/Shift}', '2099-03-22'],
      // Never before the first day allowed.
      ['{PageUp}', '2099-03-05'],
      ['{ArrowLeft}', '2099-03-05'],
      // Left to the browser, which goes back a page with it.
      ['{Alt>}{ArrowRight}{/Alt}', '2099-03-05'],
    ]) {
      await userEvent.keyboard(key ?? '');
      await waitFor(() => expect(focused()).toBe(day));
    }
    // The arrows go on from the day that has the focus, however it got it.
    screen.getByRole('button', { name: 'Friday, 6 March 2099' }).focus();
    await userEvent.keyboard('{ArrowLeft}');
    await waitFor(() => expect(focused()).toBe('2099-03-05'));
    await expect(
      screen.getByRole('grid').querySelectorAll('[tabindex="0"]')
    ).toHaveLength(1);

    // The arrows of the header move the month and keep the focus.
    const next = screen.getByRole('button', { name: 'Next month' });
    await userEvent.click(next);
    await expect(next).toHaveFocus();
    await expect(screen.getByRole('grid')).toHaveAccessibleName('April 2099');

    // Back on the grid, Enter picks.
    next.blur();
    /** @type {HTMLElement} */ (picker.querySelector('[tabindex="0"]')).focus();
    await userEvent.keyboard('{ArrowRight}');
    await userEvent.keyboard('{Enter}');
    await expect(picker.matches(':popover-open')).toBe(false);
    await expect(input).toHaveValue('2099-04-06');
  },
};

/** @type {StoryObj<typeof DateField>} */
export const ForgetsTheMonthLeft = {
  play: async ({ canvasElement: root }) => {
    const first = await open(root);
    await userEvent.click(
      first.screen.getByRole('button', { name: 'Next year' })
    );
    await expect(first.screen.getByRole('grid')).toHaveAccessibleName(
      'March 2100'
    );
    // Reopened before the browser has told anyone that it closed.
    first.picker.hidePopover();
    await Promise.resolve();
    first.toggle.click();
    await waitFor(() => expect(focused()).toBe('2099-03-18'));
    await userEvent.click(first.screen.getByRole('button', { name: 'Close' }));
    await expect(first.picker.matches(':popover-open')).toBe(false);
    await waitFor(() =>
      expect(first.picker.querySelector('[tabindex="0"]')).toHaveAttribute(
        'data-date',
        '2099-03-18'
      )
    );
  },
};

/** @type {StoryObj<typeof DateField>} */
export const ClosesBehindTheKeyboard = {
  play: async ({ canvasElement: root }) => {
    const { toggle, picker, screen } = await open(root);
    // Back to its button, which closes it with a press.
    toggle.focus();
    await expect(picker.matches(':popover-open')).toBe(true);
    screen.getByRole('button', { name: 'Close' }).focus();
    within(root).getByRole('button', { name: 'Create' }).focus();
    await expect(picker.matches(':popover-open')).toBe(false);
    await expect(
      within(root).getByRole('button', { name: 'Create' })
    ).toHaveFocus();
  },
};

/** @type {StoryObj<typeof DateField>} */
export const Typed = {
  args: { value: '' },
  play: async ({ canvasElement: root }) => {
    const { input, toggle, picker } = parts(root);
    await expect(toggle).toHaveAccessibleName('Choose date');
    await userEvent.type(input, '2099-07-09');
    await expect(input).toHaveValue('2099-07-09');
    await expect(picker.querySelector('[tabindex="0"]')).toHaveAttribute(
      'data-date',
      '2099-07-09'
    );
    await userEvent.click(within(root).getByRole('button', { name: 'Create' }));
    await expect(within(root).getByLabelText('Sent')).toHaveTextContent(
      'endsOn=2099-07-09'
    );
  },
};

/** @type {StoryObj<typeof DateField>} */
export const Missing = {
  args: { value: '' },
  play: async ({ canvasElement: root }) => {
    const { input } = parts(root);
    await expect(shows(root, 'incomplete')).toBe(false);
    // Sending the form is what makes the browser call it user-invalid.
    await userEvent.click(within(root).getByRole('button', { name: 'Create' }));
    await expect(input.matches(':user-invalid')).toBe(true);
    await expect(shows(root, 'incomplete')).toBe(true);
    await expect(shows(root, 'range')).toBe(false);
    await expect(input).toHaveAccessibleDescription('Enter a full date.');
    await expect(within(root).getByLabelText('Sent')).toHaveTextContent('');
  },
};

/** @type {StoryObj<typeof DateField>} */
export const TooEarly = {
  args: { value: '2099-03-01', hint: 'You are told a week before.' },
  play: async ({ canvasElement: root }) => {
    const { input } = parts(root);
    await expect(shows(root, 'range')).toBe(false);
    await userEvent.click(within(root).getByRole('button', { name: 'Create' }));
    await expect(shows(root, 'range')).toBe(true);
    await expect(shows(root, 'incomplete')).toBe(false);
    await expect(input).toHaveAccessibleDescription(
      'You are told a week before. Choose 5 Mar 2099 or a later day.'
    );
    const { picker } = await open(root);
    // It opens on the nearest day it can give.
    await expect(focused()).toBe('2099-03-05');
    await userEvent.click(
      /** @type {HTMLElement} */ (picker.querySelector('[tabindex="0"]'))
    );
    await expect(input).toHaveValue('2099-03-05');
    await expect(shows(root, 'range')).toBe(false);
  },
};

/** @type {StoryObj<typeof DateField>} */
export const Range = {
  args: { value: '2099-03-20', max: '2099-03-25' },
  play: async ({ canvasElement: root }) => {
    const { screen } = await open(root);
    await expect(
      screen.getByRole('button', { name: 'Thursday, 26 March 2099' })
    ).toBeDisabled();
    const next = screen.getByRole('button', { name: 'Next month' });
    await expect(next).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(next);
    await expect(screen.getByRole('grid')).toHaveAccessibleName('March 2099');
    await expect(root.querySelector('.date-field-range')).toHaveTextContent(
      'Choose a day from 5 Mar 2099 to 25 Mar 2099.'
    );
  },
};

/** @type {StoryObj<typeof DateField>} */
export const SundayFirstAndGerman = {
  render: args =>
    html`<div class="stack">
      <${InForm} ...${args} locale="en-US" label="Ends on" />
      <${InForm} ...${args} locale="de-DE" label="Endet am" max="2099-04-30" />
    </div>`,
  play: async ({ canvasElement: root }) => {
    const grids = [...root.querySelectorAll('[role="grid"]')];
    const first = grids.map(grid =>
      grid.querySelector('th')?.getAttribute('aria-label')
    );
    await expect(first).toEqual(['Sunday', 'Montag']);
    const titles = [...root.querySelectorAll('.date-picker-title')];
    await expect(titles.map(title => title.textContent?.trim())).toEqual([
      'March 2099',
      'März 2099',
    ]);
  },
};

/** @type {StoryObj<typeof DateField>} */
export const Disabled = {
  args: { disabled: true },
  play: async ({ canvasElement: root }) => {
    const { input, toggle } = parts(root);
    await expect(input).toBeDisabled();
    await expect(toggle).toBeDisabled();
  },
};

/** The choices a token's lifetime would offer. */
const LIFETIMES = [
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: 'A year' },
  { value: 'never', label: 'Never' },
  { value: 'date', label: 'On a date' },
];

/**
 * A token's form, as far as its lifetime goes. The date field is only there
 * for "On a date": a required input that is hidden could not be pointed at.
 *
 * @param {{ lifetime?: string, endsOn?: string, locale?: string }} props - The
 * choice and the day it starts with, and the language
 * @returns {any} The form
 */
const TokenForm = ({ lifetime = '90', endsOn = '', locale }) => {
  const [days, setDays] = useState(lifetime);
  const [date, setDate] = useState(endsOn);

  return html`<form
    class=${`card stack ${styles.jobFrame}`}
    aria-label="Create a token"
    onSubmit=${(/** @type {Event} */ event) => event.preventDefault()}
  >
    <${TextField}
      label="What is it for?"
      value="home-assistant"
      onInput=${() => {}}
      required=${true}
    />
    <${SelectField}
      label="Ends after"
      value=${days}
      onChange=${setDays}
      options=${LIFETIMES}
    />
    ${
      days === 'date' &&
      html`<${DateField}
        label="Ends on"
        name="endsOn"
        value=${date}
        onInput=${setDate}
        min=${tomorrow()}
        required=${true}
        locale=${locale}
        hint="You are told a week before."
      />`
    }
    <${FormActions}>
      <button type="submit" class="primary">Create</button>
    <//>
  </form>`;
};

/** @type {StoryObj<typeof DateField>} */
export const InTokenForm = {
  render: () => html`<${TokenForm} />`,
  play: async ({ canvasElement: root }) => {
    const form = within(root);
    await expect(root.querySelector('input[type="date"]')).toBeNull();
    await userEvent.selectOptions(
      form.getByRole('combobox', { name: 'Ends after' }),
      'On a date'
    );
    const { input } = parts(root);
    await expect(input).toHaveAttribute('min', tomorrow());
    await userEvent.type(input, addDays(tomorrow(), 30));
    await expect(input.checkValidity()).toBe(true);
    await userEvent.clear(input);
    await userEvent.type(input, addDays(tomorrow(), -1));
    await expect(input.validity.rangeUnderflow).toBe(true);
  },
};

/** @type {StoryObj<typeof DateField>} */
export const TokenFormOnADate = {
  render: () =>
    html`<${TokenForm} lifetime="date" endsOn=${addDays(tomorrow(), 90)} />`,
};

/** @type {StoryObj<typeof DateField>} */
export const InDialog = {
  render: () =>
    html`<${Modal}
      open
      title="Create a token"
      onClose=${() => {}}
      onSubmit=${() => {}}
    >
      <${TextField}
        label="What is it for?"
        value="home-assistant"
        onInput=${() => {}}
      />
      <${DateField}
        label="Ends on"
        value="2099-03-18"
        onInput=${() => {}}
        locale="en-GB"
      />
      <${DialogActions} onCancel=${() => {}} label="Create" />
    <//>`,
  play: async ({ canvasElement: root }) => {
    const dialog = /** @type {HTMLElement} */ (
      root.ownerDocument.querySelector('dialog')
    );
    // The calendar's own start does not take the dialog's.
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true)
    );
    await expect(focused()).toBe('');
    await open(dialog);
    await expect(focused()).toBe('2099-03-18');
  },
};
