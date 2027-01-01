import { useEffect, useState } from 'preact/hooks';
import { expect, fn, userEvent, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { useKeepFocus } from '../../lib/list-focus.mjs';
import { ActionButton } from '../buttons/action-button.mjs';
import { DeniedButton } from '../buttons/denied-button.mjs';
import { IconActionButton } from '../buttons/icon-action-button.mjs';
import { IconButton } from '../buttons/icon-button.mjs';
import { SubmitButton } from '../buttons/submit-button.mjs';
import { Icon } from '../icons.mjs';

/** @import { VNode } from 'preact' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * An action that takes a moment, like a request to the daemon.
 *
 * @returns {Promise<void>} Settles after a second
 */
const slow = () => new Promise(resolve => setTimeout(resolve, 1000));

/** @type {Meta<typeof ActionButton>} */
export default {
  title: 'Actions/ActionButton',
  component: ActionButton,
  subcomponents: { IconActionButton, DeniedButton },
  args: { onClick: slow, children: 'Retry' },
};

/** @type {StoryObj<typeof ActionButton>} */
export const Default = {};

/** @type {StoryObj<typeof ActionButton>} */
export const Kinds = {
  render: () =>
    html`<div class="row">
      <${IconActionButton} icon="pause" label="Pause" onClick=${slow} />
      <${ActionButton} onClick=${slow}>Default<//>
      <${ActionButton} class="primary" onClick=${slow}>Approve<//>
      <${ActionButton} class="danger" onClick=${slow}>Deny<//>
      <${ActionButton} class="ghost" onClick=${slow}>Withdraw<//>
      <${ActionButton} class="small" onClick=${slow}>Small<//>
    </div>`,
};

/** @type {StoryObj<typeof ActionButton>} */
export const IconOnly = {
  args: {
    class: 'small icon danger',
    label: 'Remove passkey laptop',
    children: html`<${Icon} name="trash" />`,
  },
};

/** @type {StoryObj<typeof ActionButton>} */
export const IconSizes = {
  render: () =>
    html`<div class="stack">
      <div class="row">
        <${IconButton} icon="edit" label="Edit" bordered />
        <${IconActionButton} icon="pause" label="Pause" onClick=${slow} />
        <${ActionButton} class="icon" label="Retry" onClick=${slow}>
          <${Icon} name="refresh" />
        <//>
      </div>
      <div class="row control-row" data-size="small">
        <${IconButton} icon="trash" label="Remove" bordered />
        <${ActionButton} onClick=${slow}>Save<//>
      </div>
    </div>`,
  play: async ({ canvas }) => {
    const narrow = matchMedia('(max-width: 900px), (pointer: coarse)').matches;
    for (const [label, desktop] of [
      ['Edit', 32],
      ['Pause', 32],
      ['Retry', 38.4],
      ['Remove', 32],
    ]) {
      const { width, height } = canvas
        .getByRole('button', { name: String(label) })
        .getBoundingClientRect();
      await expect(width).toBeCloseTo(narrow ? 44 : Number(desktop), 1);
      await expect(height).toBe(width);
    }
    const size = canvas
      .getByRole('button', { name: 'Save' })
      .getBoundingClientRect();
    await expect(size.height).toBe(narrow ? 44 : 32);
  },
};

/** @type {StoryObj<typeof ActionButton>} */
export const WrappedLabel = {
  render: () =>
    html`<div class="row control-row" data-size="small" style="width: 7rem">
      <${ActionButton} class="small wrap-label" onClick=${slow}
        >Review production deployment details<//
      >
    </div>`,
  play: async ({ canvas }) => {
    const button = canvas.getByRole('button', {
      name: 'Review production deployment details',
    });
    const bounds = button.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(button);
    const lines = [...range.getClientRects()];
    await expect(lines.length).toBeGreaterThan(1);
    await expect(button.scrollWidth).toBe(button.clientWidth);
    for (const line of lines) {
      await expect(line.left).toBeGreaterThan(bounds.left);
      await expect(line.right).toBeLessThan(bounds.right);
      await expect(line.top).toBeGreaterThan(bounds.top);
      await expect(line.bottom).toBeLessThan(bounds.bottom);
    }
  },
};

/** @type {StoryObj<typeof ActionButton>} */
export const Disabled = { args: { disabled: true } };

/** @type {StoryObj<typeof ActionButton>} */
export const Busy = {
  args: { onClick: () => new Promise(() => {}) },
  play: async ({ canvasElement }) => {
    canvasElement.querySelector('button')?.click();
  },
};

/** @type {StoryObj<typeof ActionButton>} */
export const BusyInLine = {
  args: { onClick: () => new Promise(() => {}) },
  render: ({ onClick }) =>
    html`<div class="stack">
      <div class="control-row" data-size="small">
        <${ActionButton} onClick=${slow}>Revoke<//>
        <${ActionButton} onClick=${onClick}>
          <span>Include waiting work</span>
        <//>
      </div>
      <div class="control-row" data-size="small">
        <${ActionButton} onClick=${onClick}>
          <${Icon} name="refresh" /><span>Refresh</span>
        <//>
        <${IconActionButton} icon="pause" label="Pause" onClick=${onClick} />
      </div>
    </div>`,
  play: async ({ canvas }) => {
    const buttons = canvas.getAllByRole('button');
    const labels = ['Include waiting work', 'Refresh'].map(label =>
      canvas.getByText(label)
    );
    const controls = [...buttons, ...labels];
    const before = controls.map(control =>
      control.getBoundingClientRect().toJSON()
    );
    for (const button of buttons.slice(1)) {
      button.click();
      await waitFor(() => expect(button).toHaveAttribute('aria-busy', 'true'));
      await expect(button.querySelector('.spinner')).toBeVisible();
      await expect(
        controls.map(control => control.getBoundingClientRect().toJSON())
      ).toEqual(before);
    }
  },
};

/**
 * An action the signed-in person's roles don't allow: it stays focusable, and
 * its tooltip says why.
 *
 * @type {StoryObj<typeof ActionButton>}
 */
export const Denied = {
  args: {
    class: 'primary',
    children: 'Approve',
    denied:
      'Your roles don’t let you decide approvals. An owner can make you an approver on the People page.',
  },
};

/**
 * Enter runs the action and leaves focus on the button, so a new press runs
 * it again: a disabled button would drop it to the top of the page.
 *
 * @type {StoryObj<typeof ActionButton>}
 */
export const KeepsFocus = {
  args: { onClick: fn(() => new Promise(resolve => setTimeout(resolve, 50))) },
  play: async ({ args, canvas }) => {
    const button = canvas.getByRole('button', { name: 'Retry' });
    button.focus();
    for (const times of [1, 2]) {
      await userEvent.keyboard('{Enter}{Enter}');
      await expect(button).toHaveAttribute('aria-busy', 'true');
      await expect(button).toHaveFocus();
      await waitFor(() => expect(button).not.toHaveAttribute('aria-busy'));
      await expect(button).toHaveFocus();
      // The second press fell into the busy time and did nothing.
      await expect(args.onClick).toHaveBeenCalledTimes(times);
    }
  },
};

/**
 * Rows that move and go, as a queue's do after each action.
 * @returns {VNode} Markup for the action button.
 */
const Rows = () => {
  useKeepFocus();
  const [focusReady, setFocusReady] = useState(false);
  // This effect runs after useKeepFocus has attached its listener.
  useEffect(() => setFocusReady(true), []);
  const [rows, setRows] = useState(['Build', 'Review', 'Deploy']);
  /** @param {string} row - The row to move */
  const down = row => {
    const index = rows.indexOf(row);
    const next = rows.toSpliced(index, 1);
    setRows(next.toSpliced(index + 1, 0, row));
  };
  return html`<ul class="stack" data-focus-ready=${focusReady}>
    ${rows.map(
      row =>
        html`<li key=${row} class="row">
          ${row}
          <${ActionButton}
            class="small"
            label=${`Move down: ${row}`}
            onClick=${() => down(row)}
            >Move down<//
          >
          <${ActionButton}
            class="small"
            label=${`Remove ${row}`}
            onClick=${() => setRows(rows.filter(other => other !== row))}
            >Remove<//
          >
        </li>`
    )}
  </ul>`;
};

/** @param {{ getAllByRole: (role: string) => HTMLElement[] }} canvas - The story
 * @returns {(string | undefined)[]} The rows that are left */
const rowsOf = canvas =>
  canvas
    .getAllByRole('listitem')
    .map(item => item.firstChild?.textContent?.trim());

/**
 * Focus stays with a row that moves, so Enter can move it on, and goes to the
 * next row, not to a button in it, when its own is gone.
 *
 * @type {StoryObj<typeof ActionButton>}
 */
export const InRowsThatMove = {
  render: () => html`<${Rows} />`,
  play: async ({ canvas }) => {
    await waitFor(() =>
      expect(canvas.getByRole('list')).toHaveAttribute(
        'data-focus-ready',
        'true'
      )
    );
    const down = canvas.getByRole('button', { name: 'Move down: Build' });
    down.focus();
    for (const order of [
      ['Review', 'Build', 'Deploy'],
      ['Review', 'Deploy', 'Build'],
    ]) {
      await userEvent.keyboard('{Enter}');
      await waitFor(() => expect(rowsOf(canvas)).toEqual(order));
      await waitFor(() => expect(down).toHaveFocus());
    }
    for (const [gone, next] of [
      ['Review', 'Deploy'],
      ['Build', 'Deploy'],
    ]) {
      canvas.getByRole('button', { name: `Remove ${gone}` }).focus();
      await userEvent.keyboard('{Enter}');
      await waitFor(() =>
        expect(canvas.getByText(next, { selector: 'li' })).toHaveFocus()
      );
    }
  },
};

/**
 * A key held until it repeats acts on one row. The next row itself gets
 * focus, where the key presses nothing, and Tab leads to its buttons.
 *
 * @type {StoryObj<typeof ActionButton>}
 */
export const HeldKeyActsOnOneRow = {
  render: () => html`<${Rows} />`,
  play: async ({ canvas }) => {
    const user = userEvent.setup({ delay: 30 });
    await waitFor(() =>
      expect(canvas.getByRole('list')).toHaveAttribute(
        'data-focus-ready',
        'true'
      )
    );
    canvas.getByRole('button', { name: 'Remove Build' }).focus();
    await user.keyboard('{Enter>12/}');
    await expect(rowsOf(canvas)).toEqual(['Review', 'Deploy']);
    await waitFor(() =>
      expect(canvas.getByText('Review', { selector: 'li' })).toHaveFocus()
    );
    await user.keyboard('{Enter}{ >6/}');
    await expect(rowsOf(canvas)).toEqual(['Review', 'Deploy']);
    await user.tab();
    await user.tab();
    await expect(
      canvas.getByRole('button', { name: 'Remove Review' })
    ).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(rowsOf(canvas)).toEqual(['Deploy']));
  },
};

/**
 * Two presses that arrive before the button is drawn as busy run the action
 * once.
 *
 * @type {StoryObj<typeof ActionButton>}
 */
export const PressedTwiceAtOnce = {
  args: { onClick: fn(() => new Promise(resolve => setTimeout(resolve, 50))) },
  play: async ({ args, canvas }) => {
    const button = canvas.getByRole('button', { name: 'Retry' });
    button.click();
    button.click();
    await waitFor(() => expect(button).not.toHaveAttribute('aria-busy'));
    await expect(args.onClick).toHaveBeenCalledTimes(1);
  },
};

/**
 * A main button keeps its look while it works, whichever kind it is.
 *
 * @type {StoryObj<typeof ActionButton>}
 */
export const BusyMainButton = {
  render: () =>
    html`<div class="row">
      <button type="button" class="primary">At rest</button>
      <${ActionButton} class="primary" onClick=${() => new Promise(() => {})}
        >Action<//
      >
      <${SubmitButton} busy>Submit<//>
    </div>`,
  play: async ({ canvas }) => {
    const action = canvas.getByRole('button', { name: 'Action' });
    action.click();
    await waitFor(() => expect(action).toHaveAttribute('aria-busy', 'true'));
    const rest = getComputedStyle(
      canvas.getByRole('button', { name: 'At rest' })
    );
    for (const name of ['Action', 'Submit']) {
      const style = getComputedStyle(canvas.getByRole('button', { name }));
      await expect(style.opacity).toBe('1');
      await expect(style.color).toBe(rest.color);
      await expect(style.backgroundColor).toBe(rest.backgroundColor);
    }
  },
};

/**
 * A button without an icon is no wider than its words need: the spinner has no
 * room of its own, and covers the words while it works.
 *
 * @type {StoryObj<typeof ActionButton>}
 */
export const NoRoomForTheSpinner = {
  render: () =>
    html`<div class="row control-row" data-size="small">
      <button type="button">Test token</button>
      <${ActionButton} onClick=${() => new Promise(() => {})}>Test token<//>
    </div>`,
  play: async ({ canvas }) => {
    const [plain, action] = canvas.getAllByRole('button', {
      name: 'Test token',
    });
    const { width } = plain.getBoundingClientRect();
    await expect(action.getBoundingClientRect().width).toBeCloseTo(width, 1);
    action.click();
    await waitFor(() => expect(action).toHaveAttribute('aria-busy', 'true'));
    const box = action.getBoundingClientRect();
    const spinner = action.querySelector('.spinner');
    const ring = /** @type {Element} */ (spinner).getBoundingClientRect();
    await expect(box.width).toBeCloseTo(width, 1);
    await expect(ring.x + ring.width / 2).toBeCloseTo(box.x + box.width / 2, 0);
    await expect(action).toHaveAccessibleName('Test token');
  },
};
