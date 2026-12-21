import { useState } from 'preact/hooks';
import { expect, userEvent, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { Modal } from '../dialog.mjs';
import { Tooltip } from '../tooltip.mjs';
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

  return html`<div style="padding-top: 12rem">
    <${Tooltip} content=${content}>
      <button type="button" class="small" onFocus=${grow}>Check</button>
    <//>
  </div>`;
};

/** @type {Meta<typeof Tooltip>} */
export default {
  title: 'Overlays/Tooltip',
  component: Tooltip,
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
    html`<div style="padding-bottom: 300vh"><${Tooltip} ...${args} /></div>`,
  play: async ({ canvasElement }) => {
    const { tip } = parts(canvasElement);
    await userEvent.tab();
    await waitFor(() => expect(tip).toBeVisible());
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
      trigger.focus();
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
