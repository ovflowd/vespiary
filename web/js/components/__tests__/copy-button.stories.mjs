import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { COPIED_MS } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { CopyButton } from '../buttons/copy-button.mjs';
import { CopyCommand } from '../buttons/copy-command.mjs';
import { CopyIconButton } from '../buttons/copy-icon-button.mjs';
import { CopyValue } from '../buttons/copy-value.mjs';
import { SecretOnce } from '../buttons/secret-once.mjs';
import { LongValue } from '../long-value.mjs';
import { Badge } from '../ui/badge.mjs';
import layout from './story-layout.module.css';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof CopyButton>} */
export default {
  title: 'Actions/CopyButton',
  component: CopyButton,
  subcomponents: {
    CopyIconButton,
    CopyCommand,
    CopyValue,
    SecretOnce,
    LongValue,
  },
  args: { text: 'vespiary status' },
};

/** @type {StoryObj<typeof CopyButton>} */
export const Default = {};

/** @type {StoryObj<typeof CopyButton>} */
export const WithLabel = { args: { label: 'Copy public key' } };

/** @type {StoryObj<typeof CopyButton>} */
export const WithName = {
  args: { label: 'Copy', name: 'Copy fix for polkit rule' },
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByRole('button', {
        name: 'Copy fix for polkit rule',
      })
    ).toHaveTextContent('Copy');
  },
};

/** @type {StoryObj<typeof CopyButton>} */
export const Compact = {
  args: { compact: true, label: 'Copy job id', name: 'Copy job id j_01ma29' },
  play: async ({ canvasElement }) => {
    const button = within(canvasElement).getByRole('button', {
      name: 'Copy job id j_01ma29',
    });
    await expect(button).toBeVisible();
    const style = getComputedStyle(button);
    await expect(style.borderWidth).toBe('0px');
    await expect(style.backgroundColor).toBe('rgba(0, 0, 0, 0)');
    await expect(style.verticalAlign).toBe('middle');
    await userEvent.tab();
    await expect(button).toHaveFocus();
    await expect(style.outlineStyle).toBe('solid');
  },
};

/**
 * A long path on one line: its start gives way, its last segment stays.
 *
 * @type {StoryObj<typeof CopyButton>}
 */
export const LongPath = {
  render: () =>
    html`<div class=${layout.narrowFrame}>
      <${LongValue}
        value="/var/lib/vespiary/worktrees/acme-web/j_01ma29xsncq7zacrbqwq90"
        label="worktree path"
      />
    </div>`,
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByRole('button', { name: 'Copy worktree path' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof CopyButton>} */
export const Value = {
  render: () =>
    html`<${CopyValue} value="claude auth login" label="Copy command" />`,
};

/** @type {StoryObj<typeof CopyButton>} */
export const Link = {
  render: () =>
    html`<${CopyValue}
      value="https://example.com/device"
      label="Copy link"
      link=${true}
    />`,
};

/** @type {StoryObj<typeof CopyButton>} */
export const ShownOnce = {
  render: () => html`<${SecretOnce} value="example-value-shown-once" />`,
};

/**
 * An icon button for a command, as a table cell puts beside a badge: its
 * tooltip shows what it copies.
 *
 * @type {StoryObj<typeof CopyButton>}
 */
export const Command = {
  render: () =>
    html`<${CopyCommand}
      command="vespiary install agents codex"
      name="Copy the install command for Codex"
    />`,
  play: async ({ canvasElement }) => {
    const button = within(canvasElement).getByRole('button', {
      name: 'Copy the install command for Codex',
    });
    await expect(button).toHaveAccessibleDescription(
      'vespiary install agents codex'
    );
    await userEvent.tab();
    await expect(button).toHaveFocus();
    const tip = /** @type {HTMLElement} */ (
      document.getElementById(button.getAttribute('aria-describedby') ?? '')
    );
    await waitFor(() => expect(tip).toBeVisible());
  },
};

/** @type {StoryObj<typeof CopyButton>} */
export const RepeatedCopy = {
  play: async ({ canvas }) => {
    const write = spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const schedule = spyOn(globalThis, 'setTimeout');
    const cancel = spyOn(globalThis, 'clearTimeout');
    try {
      const button = canvas.getByRole('button', { name: 'Copy' });
      await userEvent.click(button);
      const first = schedule.mock.calls.findIndex(
        ([, delay]) => delay === COPIED_MS
      );
      await expect(first).toBeGreaterThanOrEqual(0);
      await userEvent.click(button);
      await expect(write).toHaveBeenCalledTimes(2);
      await expect(cancel).toHaveBeenCalledWith(
        schedule.mock.results[first]?.value
      );
    } finally {
      cancel.mockRestore();
      schedule.mockRestore();
      write.mockRestore();
    }
  },
};

/** @type {StoryObj<typeof CopyButton>} */
export const BesideBadges = {
  render: () =>
    html`<div>
      <${Badge} plain>Before<//>
      <${CopyButton} compact text="example" />
      <${Badge} plain>After<//>
    </div>`,
  play: async ({ canvas }) => {
    const button = canvas.getByRole('button', { name: 'Copy' });
    await userEvent.tab();
    await expect(button).toHaveFocus();
    const box = button.getBoundingClientRect();
    const before = canvas.getByText('Before').getBoundingClientRect();
    const after = canvas.getByText('After').getBoundingClientRect();
    const style = getComputedStyle(button);
    const outline =
      Number.parseFloat(style.outlineWidth) +
      Number.parseFloat(style.outlineOffset);
    await expect(box.left - before.right).toBeGreaterThan(outline);
    await expect(after.left - box.right).toBeGreaterThan(outline);
  },
};
