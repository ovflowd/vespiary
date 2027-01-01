import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { Icon } from '../icons.mjs';
import { SplitButton } from '../split-button.mjs';

/** @import { VNode } from 'preact' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** Renders the example with a fresh menu on each render.
 * @param {Omit<Parameters<typeof SplitButton>[0], 'menu'>} args - Split button props
 * @returns {VNode} Markup for the split button.
 */
const Example = args =>
  html`<${SplitButton}
    ...${args}
    menu=${html`<button type="button" class="small ghost">
      Use for a project
    </button>`}
  />`;

/** @type {Meta<typeof SplitButton>} */
export default {
  title: 'Controls/SplitButton',
  component: SplitButton,
  render: Example,
  args: {
    label: 'Use',
    children: 'Use',
    menuLabel: 'Use options',
    onClick: fn(),
  },
};

/**
 * Checks the physical seam and logical corner styles in either direction.
 * @param {HTMLElement} group - Both halves
 */
const checkSeam = async group => {
  const [action, toggle] = within(group).getAllByRole('button');
  const start = getComputedStyle(action);
  const end = getComputedStyle(toggle);
  const first = action.getBoundingClientRect();
  const second = toggle.getBoundingClientRect();
  const rtl = start.direction === 'rtl';
  await expect(toggle.querySelector('svg')).toBeVisible();
  await expect(start.borderStartEndRadius).toBe('0px');
  await expect(start.borderEndEndRadius).toBe('0px');
  await expect(end.borderStartStartRadius).toBe('0px');
  await expect(end.borderEndStartRadius).toBe('0px');
  for (const radius of [
    start.borderStartStartRadius,
    start.borderEndStartRadius,
    end.borderStartEndRadius,
    end.borderEndEndRadius,
  ]) {
    await expect(Number.parseFloat(radius)).toBeGreaterThan(0);
  }
  await expect(start.borderInlineEndWidth).toBe('0px');
  await expect(end.borderInlineStartWidth).toBe('1px');
  await expect(end.borderInlineStartColor).not.toBe('rgba(0, 0, 0, 0)');
  await expect(end.borderInlineStartColor).not.toBe(end.borderInlineEndColor);
  await expect(rtl ? first.left : first.right).toBe(
    rtl ? second.right : second.left
  );
  await expect(first.height).toBe(second.height);
};

/** @type {StoryObj<typeof SplitButton>} */
export const Variants = {
  render: args =>
    html`<div class="row control-row top-actions">
      <${Example}
        ...${args}
        variant="primary"
        label="Add task"
        menuLabel="Task options"
        children=${html`<${Icon} name="plus" />Add task`}
      />
      <${Example} ...${args} variant="secondary" label="Run" children="Run" />
      <${Example}
        ...${args}
        variant="danger"
        label="Remove"
        children="Remove"
      />
    </div>`,
  play: async ({ canvas }) => {
    for (const group of canvas.getAllByRole('group')) {
      await checkSeam(group);
    }
  },
};

/** @type {StoryObj<typeof SplitButton>} */
export const Busy = {
  args: { onClick: () => new Promise(() => {}) },
  render: args =>
    html`<div class="row control-row" data-size="small">
      <${Example}
        ...${args}
        variant="primary"
        label="Save"
        menuLabel="Save options"
        children="Save"
      />
      <${Example} ...${args} />
      <${Example}
        ...${args}
        iconOnly
        label="Refresh"
        menuLabel="Refresh options"
        children=${html`<${Icon} name="refresh" />`}
      />
    </div>`,
  play: async ({ canvas }) => {
    for (const group of canvas.getAllByRole('group')) {
      const buttons = within(group).getAllByRole('button');
      const [action, toggle] = buttons;
      const before = buttons.map(button =>
        button.getBoundingClientRect().toJSON()
      );
      action.click();
      await waitFor(() => expect(action).toHaveAttribute('aria-busy', 'true'));
      await expect(action.querySelector('.spinner')).toBeVisible();
      await expect(toggle).toBeEnabled();
      await expect(
        buttons.map(button => button.getBoundingClientRect().toJSON())
      ).toEqual(before);
      await checkSeam(group);
    }
  },
};

/** @type {StoryObj<typeof SplitButton>} */
export const DisabledHalves = {
  render: args =>
    html`<div class="row">
      <${Example} ...${args} small disabled />
      <${Example}
        ...${args}
        small
        menuDisabled
        menuLabel="Run options"
        label="Run"
        children="Run"
      />
      <${Example}
        ...${args}
        small
        variant="primary"
        disabled
        menuDisabled
        label="Save"
        menuLabel="Save options"
        children="Save"
      />
    </div>`,
  play: async ({ canvas }) => {
    await expect(canvas.getByRole('button', { name: 'Use' })).toBeDisabled();
    await expect(
      canvas.getByRole('button', { name: 'Use options' })
    ).toBeEnabled();
    await expect(canvas.getByRole('button', { name: 'Run' })).toBeEnabled();
    await expect(
      canvas.getByRole('button', { name: 'Run options' })
    ).toBeDisabled();
    await expect(canvas.getByRole('button', { name: 'Save' })).toBeDisabled();
    await expect(
      canvas.getByRole('button', { name: 'Save options' })
    ).toBeDisabled();
    for (const group of canvas.getAllByRole('group')) {
      await checkSeam(group);
    }
  },
};

/**
 * Verifies the group owns the focus outline.
 * @param {HTMLElement} group - Split button group
 * @param {HTMLElement} half - Focused button
 */
const checkFocus = async (group, half) => {
  await checkSeam(group);
  await expect(half).toHaveFocus();
  await expect(half.matches(':focus-visible')).toBe(true);
  await expect(getComputedStyle(half).outlineStyle).toBe('none');
  await expect(getComputedStyle(group).outlineStyle).toBe('solid');
  await expect(
    Number.parseFloat(getComputedStyle(group).outlineOffset)
  ).toBeGreaterThan(0);
};

/** @type {StoryObj<typeof SplitButton>} */
export const FocusOnAction = {
  args: { variant: 'primary' },
  render: args => html`<div class="card"><${Example} ...${args} /></div>`,
  play: async ({ canvas }) => {
    await userEvent.tab();
    await checkFocus(
      canvas.getByRole('group'),
      canvas.getByRole('button', { name: 'Use' })
    );
  },
};

/** @type {StoryObj<typeof SplitButton>} */
export const FocusOnToggle = {
  render: args => html`<div class="card"><${Example} ...${args} /></div>`,
  play: async ({ canvas }) => {
    await userEvent.tab();
    await userEvent.tab();
    await checkFocus(
      canvas.getByRole('group'),
      canvas.getByRole('button', { name: 'Use options' })
    );
  },
};

/**
 * Opens the popup by keyboard and checks its position.
 * @param {ReturnType<typeof within>} canvas - Story queries
 */
const openMenu = async canvas => {
  const group = canvas.getByRole('group', { name: 'Use' });
  const toggle = canvas.getByRole('button', { name: 'Use options' });
  await userEvent.tab();
  await userEvent.tab();
  await expect(toggle).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  const menu = canvas.getByRole('group', { name: 'Use options' });
  await expect(menu).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const control = group.getBoundingClientRect();
  const panel = menu.getBoundingClientRect();
  const rtl = getComputedStyle(group).direction === 'rtl';
  await expect(panel.top).toBeGreaterThan(control.bottom);
  await expect(rtl ? panel.left : panel.right).toBeCloseTo(
    rtl ? control.left : control.right
  );
  await userEvent.tab();
  await expect(within(menu).getByRole('button')).toHaveFocus();
};

/** @type {StoryObj<typeof SplitButton>} */
export const OpenMenu = {
  render: args =>
    html`<div class="card">
      <div class="row row-actions control-row" data-size="small">
        <${Example} ...${args} />
      </div>
    </div>`,
  play: async ({ canvas }) => {
    await openMenu(canvas);
    await userEvent.keyboard('{Escape}');
    const toggle = canvas.getByRole('button', { name: 'Use options' });
    await expect(toggle).toHaveFocus();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await userEvent.keyboard('{Enter}');
  },
};

/** @type {StoryObj<typeof SplitButton>} */
export const RightToLeft = {
  render: args =>
    html`<div dir="rtl" class="card">
      <div class="row row-actions control-row" data-size="small">
        <${Example} ...${args} small variant="primary" />
      </div>
    </div>`,
  play: async ({ canvas }) => {
    await checkSeam(canvas.getByRole('group'));
    await openMenu(canvas);
  },
};
