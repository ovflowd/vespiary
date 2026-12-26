import { useCallback, useLayoutEffect, useRef, useState } from 'preact/hooks';

import { focusByKeyboard } from '../lib/last-input.mjs';
import { positionOverlay, scrollParents } from './tooltip-placement.mjs';

/** @import { RefObject } from 'preact' */

/**
 * How long a tooltip stays once the pointer leaves its trigger, so the
 * pointer can move onto the tooltip without it going away (WCAG 1.4.13).
 */
const HIDE_DELAY_MS = 150;

/** How long the scrolling lasts that brings a focused trigger into view. */
const SETTLE_MS = 100;

/**
 * Shows an open tooltip in the top layer, where the browser has popovers, so
 * no scroll container clips it and no dialog covers it, and keeps it by its
 * trigger as the page resizes or the text changes. On scroll, only a
 * toggletip with interactive content follows its trigger.
 *
 * @param {boolean} open - Whether the tooltip shows
 * @param {() => void} close - Closes it
 * @param {RefObject<HTMLElement | null>} anchor - The trigger
 * @param {RefObject<HTMLElement | null>} tip - The tooltip
 */
export const usePlacement = (open, close, anchor, tip) => {
  useLayoutEffect(() => {
    const element = tip.current;
    if (!open || !element || !anchor.current) {
      return undefined;
    }

    const tooltip = element.getAttribute('role') === 'tooltip';
    const panels = tooltip ? scrollParents(anchor.current) : [];
    // Native popovers portal into the top layer. On older browsers keep
    // the portal inside the active dialog so it stays accessible.
    const placeholder = document.createComment('tooltip');
    const popover = typeof element.showPopover === 'function';
    if (popover) {
      element.showPopover();
    } else if (tooltip) {
      element.replaceWith(placeholder);
      (anchor.current.closest('dialog') ?? document.body).append(element);
    }

    /** Moves the tooltip next to its trigger. */
    const place = () => {
      const trigger = anchor.current;
      if (!trigger) {
        return;
      }

      positionOverlay(trigger, element, panels, close);
    };
    place();
    const shown = performance.now();
    const options = { capture: true, passive: true };
    /** @param {Event} event - Scrolling inside a long tip keeps it open. */
    const scroll = event => {
      if (!tooltip || performance.now() - shown < SETTLE_MS) {
        place();
      } else if (!element.contains(/** @type {Node} */ (event.target))) {
        close();
      }
    };
    window.addEventListener('scroll', scroll, options);
    window.addEventListener('resize', place, options);
    // A live update can change the text while the tooltip is open.
    const resized = new ResizeObserver(place);
    resized.observe(element);
    resized.observe(anchor.current);
    for (const panel of panels) {
      resized.observe(panel);
    }
    window.visualViewport?.addEventListener('resize', place);
    window.visualViewport?.addEventListener('scroll', place);

    return () => {
      window.removeEventListener('scroll', scroll, options);
      window.removeEventListener('resize', place, options);
      resized.disconnect();
      window.visualViewport?.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('scroll', place);
      if (placeholder.isConnected) {
        placeholder.replaceWith(element);
      }
      if (popover && element.isConnected && element.matches(':popover-open')) {
        element.hidePopover();
      }
    };
  }, [open]);
};

/**
 * Closes an open tooltip on Escape, which then goes no further, so a dialog
 * around it stays open, and on a press anywhere but the trigger and the
 * tooltip.
 *
 * @param {boolean} open - Whether the tooltip shows
 * @param {() => void} close - Closes it
 * @param {RefObject<HTMLElement | null>} anchor - The trigger
 * @param {{tip: RefObject<HTMLElement | null>, consumeEscape?: boolean}} options - The tooltip and whether Escape reaches the parent panel
 */
export const useDismiss = (
  open,
  close,
  anchor,
  { tip, consumeEscape = true }
) => {
  // A layout effect, so Escape works from the moment the tooltip shows.
  useLayoutEffect(() => {
    if (!open) {
      return undefined;
    }

    /** @param {KeyboardEvent} event - A key pressed anywhere */
    const key = event => {
      if (event.key !== 'Escape') {
        return;
      }
      // Only a tooltip inside the active modal can handle Escape before it.
      const modal = document.activeElement?.closest('dialog:modal');
      if (!modal || modal.contains(anchor.current)) {
        if (consumeEscape) {
          event.preventDefault();
          event.stopPropagation();
        }
        close();
      }
    };
    /** @param {PointerEvent} event - A press anywhere */
    const press = event => {
      const target = /** @type {Node | null} */ (event.target);
      if (!anchor.current?.contains(target) && !tip.current?.contains(target)) {
        close();
      }
    };
    document.addEventListener('keydown', key, true);
    document.addEventListener('pointerdown', press, true);

    return () => {
      document.removeEventListener('keydown', key, true);
      document.removeEventListener('pointerdown', press, true);
    };
  }, [open]);
};

/** @type {(() => void) | undefined} */
let dismissActive;

/**
 * A preview stays open while pinned or keyboard focus is inside it.
 * @param {boolean} pinned - Whether the trigger was activated
 * @param {HTMLElement | null} trigger - The trigger button
 * @param {HTMLElement | null} panel - The panel
 * @returns {boolean} Whether the preview should stay open
 */
const previewEngaged = (pinned, trigger, panel) =>
  pinned ||
  trigger === document.activeElement ||
  Boolean(panel?.contains(document.activeElement));

/**
 * Close an overlay when its trigger disappears or its window loses focus.
 * @param {boolean} open - The overlay is visible
 * @param {() => void} close - Dismisses the overlay
 * @param {RefObject<HTMLElement | null>} anchor - The trigger
 * @param {RefObject<HTMLElement | null>} tip - The overlay
 */
const useTooltipLifetime = (open, close, anchor, tip) => {
  useLayoutEffect(() => {
    // A refresh can replace a trigger without sending leave or blur.
    if (open && (!anchor.current?.isConnected || !tip.current)) {
      close();
    }
  });
  useLayoutEffect(() => {
    if (!open) {
      return undefined;
    }
    window.addEventListener('blur', close);
    return () => window.removeEventListener('blur', close);
  }, [open]);
};

/**
 * Claim the single visible tooltip at event time, even if the previous
 * trigger is still focused or waiting for the pointer to cross the gap.
 *
 * @param {RefObject<HTMLElement | null>} anchor - The last trigger
 * @param {RefObject<HTMLElement | null>} tip - The tooltip
 * @param {boolean} interactive - Whether focus can move into the panel
 * @returns {{ open: boolean; close: () => void; show: (event: Event) => void; leave: () => void; enterTip: () => void; toggle: (event: MouseEvent) => void; }} The open state and its handlers
 */
export const useOpen = (anchor, tip, interactive = false) => {
  const [open, setOpen] = useState(false);
  const clicked = useRef(false);
  const timer = useRef(
    /** @type {ReturnType<typeof setTimeout> | undefined} */ (undefined)
  );
  const release = useCallback(() => {
    clearTimeout(timer.current);
    if (dismissActive === close) {
      dismissActive = undefined;
    }
  }, []);
  const close = useCallback(() => {
    if (interactive && tip.current?.contains(document.activeElement)) {
      anchor.current?.focus();
    }
    release();
    clicked.current = false;
    setOpen(false);
  }, []);

  useLayoutEffect(() => release, []);
  useTooltipLifetime(open, close, anchor, tip);

  /** @param {Event} event - Entry into the trigger */
  const show = event => {
    anchor.current = /** @type {HTMLElement} */ (event.currentTarget);
    clearTimeout(timer.current);
    if (dismissActive !== close) {
      dismissActive?.();
      dismissActive = close;
    }
    setOpen(true);
  };
  /** Leave time to move the pointer from the trigger onto the tooltip. */
  const leave = () => {
    clearTimeout(timer.current);
    if (
      !interactive ||
      !previewEngaged(clicked.current, anchor.current, tip.current)
    ) {
      timer.current = setTimeout(close, HIDE_DELAY_MS);
    }
  };
  /** @param {MouseEvent} event - A click or tap on a tooltip control */
  const toggle = event => {
    if (clicked.current) {
      close();
    } else {
      clicked.current = true;
      show(event);
    }
  };

  /**
   * Keep the tooltip visible while the pointer is over its text.
   * @returns {void} No return value.
   */
  const enterTip = () => clearTimeout(timer.current);
  return { open, close, show, leave, enterTip, toggle };
};

/**
 * Let touch screens use a tap without treating it as a hover.
 *
 * @param {ReturnType<typeof useOpen>} state - The tooltip's switches
 * @param {boolean} toggleOnClick - Whether a tap toggles the tooltip
 * @returns {{
 * onPointerEnter: (event: PointerEvent) => void,
 * onPointerLeave: (event: PointerEvent) => void,
 * onFocus: (event: FocusEvent) => void, onBlur: () => void,
 * onClick?: (event: MouseEvent) => void
 * }} Trigger events, including click for interactive previews
 */
export const triggerHandlers = (state, toggleOnClick) => ({
  /** @param {PointerEvent} event - Entry into the trigger */
  onPointerEnter: event => {
    if (event.pointerType !== 'touch') {
      state.show(event);
    }
  },
  /** @param {PointerEvent} event - Exit from the trigger */
  onPointerLeave: event => {
    if (event.pointerType !== 'touch') {
      state.leave();
    }
  },
  /** @param {FocusEvent} event - A dialog that opens moves focus too */
  onFocus: event => {
    if (focusByKeyboard()) {
      state.show(event);
    }
  },
  onBlur: state.close,
  ...(toggleOnClick && { onClick: state.toggle }),
});
