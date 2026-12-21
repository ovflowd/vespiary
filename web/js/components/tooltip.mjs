import { cloneElement, isValidElement, toChildArray } from 'preact';
import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'preact/hooks';

import { html } from '../lib/html.mjs';

/** @import { RefObject } from 'preact' */
/** @import { Markup } from '../types.d.ts' */

/** Space between a tooltip and its trigger, in CSS pixels. */
const GAP = 6;

/** The closest a tooltip comes to the edge of the viewport, in CSS pixels. */
const MARGIN = 8;

/**
 * How long a tooltip stays once the pointer leaves its trigger, so the
 * pointer can move onto the tooltip without it going away (WCAG 1.4.13).
 */
const HIDE_DELAY_MS = 150;

/**
 * Keeps a number between two bounds, the lower one winning when they cross.
 *
 * @param {number} value - The number
 * @param {number} low - Lower bound
 * @param {number} high - Upper bound
 * @returns {number} The number within the bounds
 */
const clamp = (value, low, high) => Math.max(low, Math.min(value, high));

/**
 * Where a tooltip goes: centred above its trigger, below it when there is no
 * room above, on the roomier side when neither fits, and always moved back
 * inside the viewport. Nowhere once its trigger has scrolled out of view, so
 * it is not left at the edge pointing at nothing.
 *
 * @param
 * {{ top: number, bottom: number, left: number, right: number, width: number }}
 * anchor - The trigger's box, in viewport coordinates
 * @param {{ width: number, height: number }} size - The tooltip's size
 * @param {{ width: number, height: number }} viewport - The viewport's size
 * @returns {{ top: number, left: number } | null} The tooltip's top left
 * corner, or null when the trigger is out of view
 */
export const placeTooltip = (anchor, size, viewport) => {
  if (
    anchor.bottom <= 0 ||
    anchor.right <= 0 ||
    anchor.top >= viewport.height ||
    anchor.left >= viewport.width
  ) {
    return null;
  }

  const above = anchor.top - GAP - size.height;
  const below = anchor.bottom + GAP;
  const fitsAbove = above >= MARGIN;
  const fitsBelow = below + size.height <= viewport.height - MARGIN;
  const roomierAbove = anchor.top > viewport.height - anchor.bottom;
  const top = fitsAbove || (!fitsBelow && roomierAbove) ? above : below;
  const left = anchor.left + anchor.width / 2 - size.width / 2;

  return {
    top: clamp(top, MARGIN, viewport.height - MARGIN - size.height),
    left: clamp(left, MARGIN, viewport.width - MARGIN - size.width),
  };
};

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
    if (!open || !element) {
      return undefined;
    }

    // Without popovers the tooltip is a fixed element above the page.
    const popover = typeof element.showPopover === 'function';
    if (popover) {
      element.showPopover();
    }

    /** Moves the tooltip next to its trigger. */
    const place = () => {
      const trigger = anchor.current;
      if (!trigger) {
        return;
      }

      const root = document.documentElement;
      const spot = placeTooltip(
        trigger.getBoundingClientRect(),
        { width: element.offsetWidth, height: element.offsetHeight },
        { width: root.clientWidth, height: root.clientHeight }
      );
      if (!spot) {
        close();
        return;
      }

      element.style.setProperty('--tooltip-top', `${Math.round(spot.top)}px`);
      element.style.setProperty('--tooltip-left', `${Math.round(spot.left)}px`);
    };
    place();
    const options = { capture: true, passive: true };
    const scroll = element.getAttribute('role') === 'tooltip' ? close : place;
    window.addEventListener('scroll', scroll, options);
    window.addEventListener('resize', place, options);
    // A live update can change the text while the tooltip is open.
    const resized = new ResizeObserver(place);
    resized.observe(element);

    return () => {
      window.removeEventListener('scroll', scroll, options);
      window.removeEventListener('resize', place, options);
      resized.disconnect();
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
 * @param {RefObject<HTMLElement | null>} tip - The tooltip
 */
const useDismiss = (open, close, anchor, tip) => {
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
        event.preventDefault();
        event.stopPropagation();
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
 * Claim the single visible tooltip at event time, even if the previous
 * trigger is still focused or waiting for the pointer to cross the gap.
 *
 * @param {RefObject<HTMLElement | null>} anchor - The last trigger
 * @param {RefObject<HTMLElement | null>} tip - The tooltip
 * @returns The open state and its handlers
 */
const useOpen = (anchor, tip) => {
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
    release();
    clicked.current = false;
    setOpen(false);
  }, []);

  useLayoutEffect(() => release, []);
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
    timer.current = setTimeout(close, HIDE_DELAY_MS);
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

  /** Keep the tooltip visible while the pointer is over its text. */
  const enterTip = () => clearTimeout(timer.current);
  return { open, close, show, leave, enterTip, toggle };
};

/**
 * Let touch screens use a tap without treating it as a hover.
 *
 * @param {ReturnType<typeof useOpen>} state - The tooltip's switches
 * @param {boolean} toggleOnClick - Whether a tap toggles the tooltip
 * @returns The trigger's event handlers
 */
const triggerHandlers = (state, toggleOnClick) => ({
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
  onFocus: state.show,
  onBlur: state.close,
  ...(toggleOnClick && { onClick: state.toggle }),
});

/**
 * Calls the trigger's own handlers before the tooltip's.
 *
 * @param {Record<string, any>} own - The trigger's props
 * @param {Record<string, (event: any) => void>} handlers - The tooltip's
 * handlers
 * @returns {Record<string, (event: any) => void>} Handlers that call both
 */
const chain = (own, handlers) =>
  Object.fromEntries(
    Object.entries(handlers).map(([name, handler]) => [
      name,
      (/** @type {any} */ event) => {
        own[name]?.(event);
        handler(event);
      },
    ])
  );

/**
 * A short text about an element, shown next to it while the pointer is over
 * it or it has keyboard focus. A tap can toggle it on touch screens unless
 * the trigger has its own action. The element names
 * the tooltip with `aria-describedby`, so screen readers read the text as its
 * description, open or not. The tooltip sits in the top layer, out of the
 * page's flow, so it never moves the layout, and stays inside the viewport.
 *
 * @param {{ content: Markup, children: Markup, toggleOnClick?: boolean, description?: Markup }}
 * props - The text, optional closed description, click behavior and the one
 * element it is about: focusable, like a button, so the keyboard reaches it
 * @returns {Markup} The element and its tooltip
 */
export const Tooltip = ({
  content,
  children,
  toggleOnClick = true,
  description = content,
}) => {
  const id = `tip-${useId()}`;
  const anchor = useRef(/** @type {HTMLElement | null} */ (null));
  const tip = useRef(/** @type {HTMLElement | null} */ (null));
  const state = useOpen(anchor, tip);
  usePlacement(state.open, state.close, anchor, tip);
  useDismiss(state.open, state.close, anchor, tip);

  const [element] = toChildArray(children);
  if (!content || !isValidElement(element)) {
    return children;
  }

  const own = /** @type {Record<string, any>} */ (element.props);
  const body = state.open ? content : description;
  const described = [own['aria-describedby'], body && id]
    .filter(Boolean)
    .join(' ');

  return html`${cloneElement(element, {
      ...chain(own, triggerHandlers(state, toggleOnClick)),
      'aria-describedby': described || undefined,
    })}<span
      ref=${tip}
      id=${id}
      role="tooltip"
      class="tooltip"
      popover="manual"
      hidden=${!state.open}
      onPointerEnter=${state.enterTip}
      onPointerLeave=${state.leave}
      >${body}</span
    >`;
};

/**
 * A button that opens a small panel beside it, for content a tooltip cannot
 * hold, such as buttons. Unlike a tooltip it opens only on a click, tap,
 * Enter or Space, and the keyboard tabs on into it. Escape closes it and
 * returns focus to the button; so does a press elsewhere, without moving
 * focus.
 *
 * @param
 * {{ label: string, icon: Markup, children: Markup, class?: string, closeOnSelect?: boolean, triggerClass?: string }}
 * props - The button's accessible name and title, its icon, the panel, and
 * the panel's classes
 * @returns {Markup} The button and its panel
 */
export const Toggletip = ({
  label,
  icon,
  children,
  class: extra,
  closeOnSelect,
  triggerClass,
}) => {
  const id = `toggletip-${useId()}`;
  const anchor = useRef(/** @type {HTMLElement | null} */ (null));
  const tip = useRef(/** @type {HTMLElement | null} */ (null));
  const [open, setOpen] = useState(false);
  /** Closes the panel, giving focus back to the button when it was inside. */
  const close = () => {
    if (tip.current?.contains(document.activeElement)) {
      anchor.current?.focus();
    }
    setOpen(false);
  };
  usePlacement(open, close, anchor, tip);
  useDismiss(open, close, anchor, tip);

  return html`<button
      ref=${anchor}
      type="button"
      class=${triggerClass ?? 'small icon ghost'}
      title=${label}
      aria-expanded=${open ? 'true' : 'false'}
      aria-controls=${id}
      onClick=${() => setOpen(!open)}
    >
      ${icon}<span class="sr-only">${label}</span>
    </button>
    <div
      ref=${tip}
      id=${id}
      role="group"
      onClick=${closeOnSelect ? close : undefined}
      aria-label=${label}
      class=${['toggletip', extra].filter(Boolean).join(' ')}
      popover="manual"
      hidden=${!open}
    >
      ${children}
    </div>`;
};

/**
 * @param {HTMLElement} node - Single-line label
 * @param {(clipped:boolean)=>void} report - Update when available width changes
 * @returns {()=>void} Stop observing the label
 */
const observeWidth = (node, report) => {
  /** Compare the full line with the space left by adjacent icons. */
  const measure = () => report(node.scrollWidth > node.clientWidth);
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(node);
  return () => observer.disconnect();
};

/**
 * Remeasure when content changes even if the column stays the same width.
 * @param {string} value - Text being measured
 * @returns {[import('preact').RefCallback<HTMLElement>, boolean]} Label ref and overflow state
 */
export const useTruncated = value => {
  const [clipped, setClipped] = useState(false);
  const ref = useCallback(
    /** @param {HTMLElement|null} node - Label */ node => {
      if (!node) {
        return undefined;
      }
      return observeWidth(node, setClipped);
    },
    [value]
  );
  return [ref, clipped];
};

/**
 * Restore the full text of an ellipsized native label only while it is cut.
 * @param {string} text - Full value
 * @param {string} [extra] - Evidence available even when the value fits
 * @returns {import('preact').RefCallback<HTMLElement>} Ref for the label
 */
export const overflowTitle = (text, extra) => node => {
  if (!node) {
    return undefined;
  }
  return observeWidth(node, clipped => {
    const title = clipped ? text : extra;
    if (title && (clipped || !node.textContent?.includes(title))) {
      node.title = title;
    } else {
      node.removeAttribute('title');
    }
  });
};
