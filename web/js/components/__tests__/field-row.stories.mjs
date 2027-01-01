import { expect } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { FieldRow } from '../field-row.mjs';
import { SelectField } from '../fields/select-field.mjs';
import { TextField } from '../fields/text-field.mjs';
import styles from './field-row.module.css';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof FieldRow>} */
export default {
  title: 'Forms/FieldRow',
  component: FieldRow,
};

/**
 * @param {HTMLElement} canvas - Rendered story
 * @returns {DOMRect[]} The boxes of the control and its button
 */
const boxes = canvas =>
  Array.from(canvas.querySelectorAll('select, input, button'), control =>
    control.getBoundingClientRect()
  );

/** @param {{canvasElement: HTMLElement}} context - Story context */
async function aligned({ canvasElement }) {
  const [field, button] = boxes(canvasElement);
  await expect(Math.abs(field.height - button.height)).toBeLessThan(1);
  await expect(Math.abs(field.top - button.top)).toBeLessThan(1);
}

/** @type {StoryObj<typeof FieldRow>} */
export const Select = {
  render: () =>
    html`<${FieldRow}>
      <${SelectField}
        label="Install on"
        value="Node"
        options=${['Node']}
        onChange=${() => {}}
      />
      <button class="primary">Install 8b</button>
    <//>`,
  play: aligned,
};

/** @type {StoryObj<typeof FieldRow>} */
export const Hint = {
  render: () =>
    html`<${FieldRow}>
      <${TextField}
        label="Command"
        hint="Check this command before running it."
        value=""
        onInput=${() => {}}
      />
      <button>Check</button>
    <//>`,
  play: aligned,
};

/** @type {StoryObj<typeof FieldRow>} */
export const Invalid = {
  render: () =>
    html`<${FieldRow}>
      <${TextField}
        label="Command"
        error="Enter a command."
        value=""
        onInput=${() => {}}
      />
      <button>Check</button>
    <//>`,
  play: aligned,
};

/** @type {StoryObj<typeof FieldRow>} */
export const Narrow = {
  render: Select.render,
  decorators: [Story => html`<div class=${styles.narrow}><${Story} /></div>`],
  play: async ({ canvasElement }) => {
    const [field, button] = boxes(canvasElement);
    await expect(button.top).toBeGreaterThan(field.bottom);
    await expect(Math.abs(button.width - field.width)).toBeLessThan(1);
  },
};

/**
 * A long label and hint take the whole row, not only the room above and below
 * the control that the button leaves.
 *
 * @type {StoryObj<typeof FieldRow>}
 */
export const LongLabelAndHint = {
  render: () =>
    html`<div class=${styles.phone}>
      <${FieldRow}>
        <${TextField}
          label="Token for GitHub Projects only"
          hint="Sealed, and used by this project alone. For github.com."
          value=""
          onInput=${() => {}}
        />
        <button>Save token</button>
      <//>
    </div>`,
  play: async ({ canvasElement, canvas }) => {
    const row = canvas.getByRole('button').parentElement;
    const { width } = /** @type {Element} */ (row).getBoundingClientRect();
    for (const text of [/^Token for/, /^Sealed/]) {
      const box = canvas.getByText(text).getBoundingClientRect();
      await expect(box.width).toBeCloseTo(width, 0);
    }
    await aligned({ canvasElement });
  },
};
