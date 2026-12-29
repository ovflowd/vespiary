import { useRef, useState } from 'preact/hooks';

import { html, wordsOf } from '../../lib/html.mjs';
import { toastError } from '../../lib/toast.mjs';
import { Tooltip } from '../tooltip.mjs';
import { Spinner } from '../ui/spinner.mjs';
import { DeniedButton } from './denied-button.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { ActionButtonProps } from './types.d.ts' */

/**
 * What a button's tooltip adds to it. An icon button needs its name there,
 * one with words only a hint that says something else.
 *
 * @param {{ title?: string, label?: string, children: Markup, class?: string }} props
 * - The hint, the accessible name, the content and the classes
 * @returns {string | undefined} The text to show, if any
 */
const hintBeyond = ({ title, label, children, class: names = '' }) => {
  if (names.split(' ').includes('icon')) {
    return title ?? label;
  }
  const shown = wordsOf(children).toLowerCase();
  return title && !shown.startsWith(title.toLowerCase()) ? title : undefined;
};

/**
 * A held Enter repeats, and each repeat would press the button again: by then
 * it may stand for the row that took this one's place. Nothing is remembered
 * between keys, so no other press is ever dropped.
 *
 * @param {KeyboardEvent} event - A key going down on the button
 */
const oncePerPress = event => {
  if (event.repeat && event.key === 'Enter') {
    event.preventDefault();
  }
};

/**
 * Keeps an action in flight across renders and reports failures.
 * @param {() => unknown} onClick - The action
 * @returns {{ busy: boolean; run: () => Promise<void> }} The busy and run.
 */
const useAction = onClick => {
  const [busy, setBusy] = useState(false);
  // The state is drawn a moment later than a repeated key arrives.
  const running = useRef(false);
  /** Runs the action once, reporting a failure as a toast. */
  const run = async () => {
    if (running.current) {
      return;
    }
    running.current = true;
    setBusy(true);

    try {
      await onClick();
    } catch (error) {
      toastError(error);
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return { busy, run };
};

/**
 * Button running an async action: aria-busy and without effect while it runs,
 * errors become a toast. It is never `disabled` then: the browser would drop
 * the focus on it, and the keyboard would lose its place. A press that
 * arrives while it runs starts nothing, and a held Enter presses it once.
 * With `denied`, the signed-in person may not run it: the button says why in
 * a tooltip and does nothing.
 *
 * @param {ActionButtonProps} props - The action and the native button attributes
 * @returns {Markup} The button
 */
export const ActionButton = ({
  onClick,
  children,
  class: className,
  label,
  disabled,
  title,
  opensDialog,
  denied,
  ...button
}) => {
  const { busy, run } = useAction(onClick);

  if (denied) {
    return html`<${DeniedButton}
      reason=${denied}
      class=${className}
      label=${label}
      >${children}<//
    >`;
  }

  const hint = hintBeyond({ title, label, children, class: className });
  return html`<${Tooltip} toggleOnClick=${false} content=${hint}>
    <button
      ...${button}
      type="button"
      class=${className}
      aria-label=${label}
      disabled=${disabled && !busy}
      aria-haspopup=${opensDialog ? 'dialog' : undefined}
      aria-disabled=${busy ? 'true' : undefined}
      aria-busy=${busy ? 'true' : undefined}
      onClick=${run}
      onKeyDown=${oncePerPress}
    >
      ${children}<span class="action-progress" aria-hidden="true"
        >${busy ? html`<${Spinner} />` : null}</span
      >
    </button>
  <//>`;
};
