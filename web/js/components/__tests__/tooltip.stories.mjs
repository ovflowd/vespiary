import { useState } from 'preact/hooks';
import { expect, userEvent, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { Modal } from '../dialog.mjs';
import { Toggletip, Tooltip } from '../tooltip.mjs';
import layout from './story-layout.module.css';
import styles from './tooltip-edges.module.css';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const DETAIL =
  'no account on a known host to check the key against (set the profile account)';

/** Longer than the hide delay of tooltip.mjs. */
const PAST_HIDE_DELAY_MS = 400;

/**
 * The trigger and the tooltip of a story.
 *
 * @param {HTMLElement} root - The story's root
 * @returns {{ trigger: HTMLElement, tip: HTMLElement }} The two elements
 */
const parts = root => ({
  trigger: /** @type {HTMLElement} */ (
    root.querySelector('[aria-describedby]')
  ),
  tip: /** @type {HTMLElement} */ (root.querySelector('[role="tooltip"]')),
});

/**
 * Waits a moment.
 *
 * @param {number} ms - How long
 * @returns {Promise<void>} Settles after it
 */
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * A tooltip in a modal that is open from the start.
 *
 * @param {any} props - The tooltip's props
 * @returns {any} The modal
 */
const InAModal = props => {
  const [open, setOpen] = useState(true);

  return html`<${Modal}
    open=${open}
    title="Git profile"
    onClose=${() => setOpen(false)}
  >
    <p><${Tooltip} ...${props} /></p>
  <//>`;
};

/**
 * A tooltip whose text grows a moment after its trigger gets focus, as a live
 * update can change it while it is open.
 *
 * @param {any} props - The tooltip's props
 * @returns {any} The tooltip
 */
const Growing = props => {
  const [content, setContent] = useState(props.content);
  const grow = () =>
    setTimeout(() => setContent(`${props.content} `.repeat(4)), 100);

  return html`<div class=${layout.tooltipOffset}>
    <${Tooltip} content=${content}>
      <button type="button" class="small" onFocus=${grow}>Check</button>
    <//>
  </div>`;
};

/** @type {Meta<typeof Tooltip>} */
export default {
  title: 'Overlays/Tooltip',
  component: Tooltip,
  subcomponents: { Toggletip },
  args: {
    content: DETAIL,
    children: html`<button type="button" class="small">Check</button>`,
  },
};

/** @type {StoryObj<typeof Tooltip>} */
export const Closed = {
  play: async ({ canvasElement }) => {
    const { trigger, tip } = parts(canvasElement);
    await expect(trigger.getAttribute('aria-describedby')).toBe(tip.id);
    await expect(tip).not.toBeVisible();
  },
};

/** @type {StoryObj<typeof Tooltip>} */
export const OnFocus = {
  play: async ({ canvasElement }) => {
    const { trigger, tip } = parts(canvasElement);
    const before = canvasElement.getBoundingClientRect();
    await userEvent.tab();
    await expect(trigger).toHaveFocus();
    await waitFor(() => expect(tip).toBeVisible());
    const after = canvasElement.getBoundingClientRect();
    await expect(after.height).toBe(before.height);
    await expect(after.width).toBe(before.width);
  },
};

/** @type {StoryObj<typeof Tooltip>} */
export const OnHover = {
  play: async ({ canvasElement }) => {
    const { trigger, tip } = parts(canvasElement);
    await userEvent.hover(trigger);
    await waitFor(() => expect(tip).toBeVisible());
    // The pointer can move onto the tooltip, to read or select it.
    await userEvent.unhover(trigger);
    await userEvent.hover(tip);
    await pause(PAST_HIDE_DELAY_MS);
    await expect(tip).toBeVisible();
  },
};

/** @type {StoryObj<typeof Tooltip>} */
export const LeavingHides = {
  play: async ({ canvasElement }) => {
    const { trigger, tip } = parts(canvasElement);
    await userEvent.hover(trigger);
    await waitFor(() => expect(tip).toBeVisible());
    await userEvent.unhover(trigger);
    await waitFor(() => expect(tip).not.toBeVisible());
  },
};

/** @type {StoryObj<typeof Tooltip>} */
export const EscapeCloses = {
  play: async ({ canvasElement }) => {
    const { trigger, tip } = parts(canvasElement);
    await userEvent.tab();
    await waitFor(() => expect(tip).toBeVisible());
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(tip).not.toBeVisible());
    await expect(trigger).toHaveFocus();
  },
};

/** @type {StoryObj<typeof Tooltip>} */
export const TapToggles = {
  play: async ({ canvasElement }) => {
    const { trigger, tip } = parts(canvasElement);
    await userEvent.pointer({ keys: '[TouchA]', target: trigger });
    await waitFor(() => expect(tip).toBeVisible());
    await userEvent.pointer({ keys: '[TouchA]', target: trigger });
    await waitFor(() => expect(tip).not.toBeVisible());
    await userEvent.pointer({ keys: '[TouchA]', target: trigger });
    await waitFor(() => expect(tip).toBeVisible());
    // A tap anywhere else closes it.
    await userEvent.pointer({ keys: '[TouchA]', target: document.body });
    await waitFor(() => expect(tip).not.toBeVisible());
  },
};

/** @type {StoryObj<typeof Tooltip>} */
export const AtTheEdge = {
  render: args => html`<div class="row end"><${Tooltip} ...${args} /></div>`,
  play: async ({ canvasElement }) => {
    const { tip } = parts(canvasElement);
    await userEvent.tab();
    await waitFor(() => expect(tip).toBeVisible());
    const box = tip.getBoundingClientRect();
    const width = document.documentElement.clientWidth;
    await expect(box.left).toBeGreaterThanOrEqual(8);
    await expect(box.right).toBeLessThanOrEqual(width - 8 + 1);
  },
};

/** @type {StoryObj<typeof Tooltip>} */
export const EscapeInAModal = {
  render: args => html`<${InAModal} ...${args} />`,
  play: async ({ canvasElement }) => {
    const dialog = /** @type {HTMLDialogElement} */ (
      canvasElement.querySelector('dialog')
    );
    await waitFor(() => expect(dialog.open).toBe(true));
    await userEvent.tab();
    /** @type {KeyboardEvent[]} */
    const reached = [];
    dialog.addEventListener('keydown', event => reached.push(event));
    const { trigger, tip } = parts(dialog.querySelector('p') ?? dialog);
    trigger.focus();
    await waitFor(() => expect(tip).toBeVisible());
    // The Escape that closes the tooltip goes no further, so the dialog,
    // which closes on the Escape that reaches it, stays open.
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(tip).not.toBeVisible());
    await expect(reached).toHaveLength(0);
    await expect(dialog.open).toBe(true);
    await userEvent.keyboard('{Escape}');
    await expect(reached).toHaveLength(1);
  },
};

/** @type {StoryObj<typeof Tooltip>} */
export const TextChangesWhileOpen = {
  render: args => html`<${Growing} ...${args} />`,
  play: async ({ canvasElement }) => {
    const { trigger, tip } = parts(canvasElement);
    await userEvent.tab();
    await waitFor(() => expect(tip).toBeVisible());
    const height = tip.getBoundingClientRect().height;
    await waitFor(() =>
      expect(tip.getBoundingClientRect().height).toBeGreaterThan(height)
    );
    // Placed again for its new size, it still clears its trigger.
    await waitFor(() =>
      expect(tip.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        trigger.getBoundingClientRect().top
      )
    );
  },
};

/** @type {StoryObj<typeof Tooltip>} */
export const ScrollingCloses = {
  render: args =>
    html`<div class=${layout.tooltipScroll}><${Tooltip} ...${args} /></div>`,
  play: async ({ canvasElement }) => {
    const { tip } = parts(canvasElement);
    await userEvent.tab();
    await waitFor(() => expect(tip).toBeVisible());
    await pause(PAST_HIDE_DELAY_MS);
    // Even a small scroll should dismiss it with the trigger still in view.
    window.scrollTo(0, 4);
    try {
      await waitFor(() => expect(tip).not.toBeVisible());
    } finally {
      window.scrollTo(0, 0);
    }
  },
};

/**
 * Focus that a script moves after a press shows no tooltip: a dialog that
 * opens would cover its first line.
 *
 * @type {StoryObj<typeof Tooltip>}
 */
export const NotAfterAPress = {
  render: args =>
    html`<button
        type="button"
        onClick=${() => document.getElementById('next')?.focus()}
      >
        Open
      </button>
      <${Tooltip} ...${args}
        ><button type="button" id="next">Check</button><//
      >`,
  play: async ({ canvas }) => {
    const next = canvas.getByRole('button', { name: 'Check' });
    await userEvent.click(canvas.getByRole('button', { name: 'Open' }));
    await expect(next).toHaveFocus();
    await expect(canvas.queryByRole('tooltip')).toBeNull();
    await userEvent.tab({ shift: true });
    await userEvent.tab();
    await expect(next).toHaveFocus();
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent(DETAIL);
  },
};

/**
 * Text with a tooltip is no stop for the keyboard, and a name that says it
 * all is not described by itself.
 *
 * @type {StoryObj<typeof Tooltip>}
 */
export const OnText = {
  render: () =>
    html`<${Tooltip} content="Dec 22, 2026, 11:45 AM"
        ><time tabindex="0">yesterday</time><//
      >
      <${Tooltip} content="Remove"
        ><button type="button" aria-label="Remove Update docs">x</button><//
      >`,
  play: async ({ canvas }) => {
    await userEvent.tab();
    const remove = canvas.getByRole('button', { name: 'Remove Update docs' });
    await expect(remove).toHaveFocus();
    await expect(remove).not.toHaveAttribute('aria-describedby');
    await userEvent.pointer({
      keys: '[TouchA]',
      target: canvas.getByText('yesterday'),
    });
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent('Dec 22');
  },
};

/**
 * A menu closes when the keyboard leaves it, so what gets focus next is not
 * hidden behind it.
 *
 * @type {StoryObj<typeof Tooltip>}
 */
export const MenuLeft = {
  render: () =>
    html`<${Toggletip} label="Actions" icon="…" closeOnSelect
        ><button type="button">Rename</button
        ><button type="button" class="danger">Remove</button><//
      ><button type="button">After</button>`,
  play: async ({ canvas }) => {
    const trigger = canvas.getByRole('button', { name: 'Actions' });
    await userEvent.click(trigger);
    const menu = canvas.getByRole('group', { name: 'Actions' });
    await expect(menu).toBeVisible();
    await userEvent.tab();
    await userEvent.tab();
    await expect(canvas.getByRole('button', { name: 'Remove' })).toHaveFocus();
    await userEvent.tab();
    await expect(canvas.getByRole('button', { name: 'After' })).toHaveFocus();
    await expect(menu).not.toBeVisible();
    await userEvent.click(trigger);
    await userEvent.click(canvas.getByRole('button', { name: 'Rename' }));
    await expect(menu).not.toBeVisible();
  },
};

/**
 * @param {boolean} inset - Use a smaller scrolling panel
 * @returns {StoryObj<typeof Tooltip>} Corner triggers cover both axes at once
 */
const edges = inset => ({
  render: () =>
    html`<div class=${inset ? `${styles.edges} ${styles.panel}` : styles.edges}>
      ${['Top left', 'Top right', 'Bottom left', 'Bottom right'].map(label => html`<${Tooltip} content=${'long-label-'.repeat(14)}><button type="button">${label}</button><//>`)}
    </div>`,
  play: async ({ canvasElement }) => {
    const panel = /** @type {HTMLElement} */ (
      canvasElement.querySelector(`.${styles.edges}`)
    );
    const bounds = panel.getBoundingClientRect();
    for (const trigger of panel.querySelectorAll('button')) {
      await userEvent.tab();
      await expect(trigger).toHaveFocus();
      const tip = /** @type {HTMLElement} */ (
        document.getElementById(trigger.getAttribute('aria-describedby') ?? '')
      );
      await waitFor(() => expect(tip).toBeVisible());
      const box = tip.getBoundingClientRect();
      await expect(box.left).toBeGreaterThanOrEqual(bounds.left + 8);
      await expect(box.right).toBeLessThanOrEqual(bounds.right - 8);
      await expect(box.top).toBeGreaterThanOrEqual(bounds.top + 8);
      await expect(box.bottom).toBeLessThanOrEqual(bounds.bottom - 8);
      const anchor = trigger.getBoundingClientRect();
      const arrow = Number.parseFloat(getComputedStyle(tip, '::before').left);
      await expect(box.left + arrow).toBeCloseTo(
        anchor.left + anchor.width / 2,
        1
      );
      await expect(box.top >= anchor.bottom || box.bottom <= anchor.top).toBe(
        true
      );
    }
  },
});

export const ViewportEdges = { ...edges(false) };
export const PanelEdges = { ...edges(true) };
