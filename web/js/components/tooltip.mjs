import { cloneElement, isValidElement, toChildArray } from 'preact';
import {
  useEffect,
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
 * trigger while the page scrolls or resizes and while its text changes. It
 * closes once its trigger scrolls out of view.
 *
 * @param {boolean} open - Whether the tooltip shows
 * @param {() => void} close - Closes it
 * @param {RefObject<HTMLElement | null>} anchor - The trigger
 * @param {RefObject<HTMLElement | null>} tip - The tooltip
 */
const usePlacement = (open, close, anchor, tip) => {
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
    window.addEventListener('scroll', place, options);
    window.addEventListener('resize', place, options);
    // A live update can change the text while the tooltip is open.
    const resized = new ResizeObserver(place);
    resized.observe(element);

    return () => {
      window.removeEventListener('scroll', place, options);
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

/**
 * @typedef {object} OpenState
 * @property {boolean} open - Whether the tooltip shows
 * @property {{ hover: boolean, focus: boolean, pinned: boolean }} why - What
 * holds it open
 * @property {() => void} sync - Opens or closes it by what holds it open now
 * @property {() => void} close - Closes it, whatever held it open
 * @property {(on: boolean) => void} hover - Says whether a mouse is over the
 * trigger or the tooltip; it goes off after a delay
 */

/**
 * Whether a tooltip is open and why: a mouse over its trigger or itself,
 * focus on the trigger, or a click or tap that pinned it. It closes once none
 * of them holds, or on Escape.
 *
 * @returns {OpenState} The state and its switches
 */
const useOpen = () => {
  const [open, setOpen] = useState(false);
  const why = useRef({ hover: false, focus: false, pinned: false });
  const timer = useRef(
    /** @type {ReturnType<typeof setTimeout> | undefined} */ (undefined)
  );
  /** Opens or closes the tooltip by what holds it open now. */
  const sync = () => {
    const { hover, focus, pinned } = why.current;
    setOpen(hover || focus || pinned);
  };
  /** Closes the tooltip, whatever held it open. */
  const close = () => {
    clearTimeout(timer.current);
    Object.assign(why.current, { hover: false, focus: false, pinned: false });
    setOpen(false);
  };
  /** @param {boolean} on - Whether a mouse is over the trigger or the tooltip */
  const hover = on => {
    clearTimeout(timer.current);
    if (on) {
      why.current.hover = true;
      sync();
    } else {
      timer.current = setTimeout(() => {
        why.current.hover = false;
        sync();
      }, HIDE_DELAY_MS);
    }
  };

  useEffect(() => () => clearTimeout(timer.current), []);

  return { open, why: why.current, sync, close, hover };
};

/**
 * The handlers a tooltip puts on its trigger. Each remembers the element it
 * runs on, which the tooltip is placed by. A tap fires pointer events too,
 * but it opens the tooltip as a click, which pins it.
 *
 * @param {RefObject<HTMLElement | null>} anchor - Set to the trigger
 * @param {OpenState} state - The tooltip's state
 * @returns {Record<string, (event: any) => void>} The handlers, by prop
 */
const triggerHandlers = (anchor, { why, sync, close, hover }) => {
  /** @param {Event} event - An event of the trigger */
  const from = event => {
    anchor.current = /** @type {HTMLElement} */ (event.currentTarget);
  };

  return {
    /** @param {PointerEvent} event - The pointer entered the trigger */
    onPointerEnter: event => {
      if (event.pointerType !== 'touch') {
        from(event);
        hover(true);
      }
    },
    /** @param {PointerEvent} event - The pointer left the trigger */
    onPointerLeave: event => {
      if (event.pointerType !== 'touch') {
        hover(false);
      }
    },
    /** @param {FocusEvent} event - The trigger got focus */
    onFocus: event => {
      from(event);
      why.focus = true;
      sync();
    },
    /** Focus left the trigger, which unpins the tooltip too. */
    onBlur: () => {
      why.focus = false;
      why.pinned = false;
      sync();
    },
    /** @param {MouseEvent} event - A click, tap, Enter or Space */
    onClick: event => {
      from(event);
      if (why.pinned) {
        close();
      } else {
        why.pinned = true;
        sync();
      }
    },
  };
};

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
 * it or it has keyboard focus, and pinned open by a click or tap, which
 * touch screens need. Escape or a press elsewhere closes it. The element names
 * the tooltip with `aria-describedby`, so screen readers read the text as its
 * description, open or not. The tooltip sits in the top layer, out of the
 * page's flow, so it never moves the layout, and stays inside the viewport.
 *
 * @param {{ content: Markup, children: Markup }} props - The text, and the one
 * element it is about: focusable, like a button, so the keyboard reaches it
 * @returns {Markup} The element and its tooltip
 */
export const Tooltip = ({ content, children }) => {
  const id = `tip-${useId()}`;
  const anchor = useRef(/** @type {HTMLElement | null} */ (null));
  const tip = useRef(/** @type {HTMLElement | null} */ (null));
  const state = useOpen();
  usePlacement(state.open, state.close, anchor, tip);
  useDismiss(state.open, state.close, anchor, tip);

  const [element] = toChildArray(children);
  if (!content || !isValidElement(element)) {
    return children;
  }

  const own = /** @type {Record<string, any>} */ (element.props);
  const described = [own['aria-describedby'], id].filter(Boolean).join(' ');

  return html`${cloneElement(element, {
      ...chain(own, triggerHandlers(anchor, state)),
      'aria-describedby': described,
    })}<span
      ref=${tip}
      id=${id}
      role="tooltip"
      class="tooltip"
      popover="manual"
      hidden=${!state.open}
      onPointerEnter=${() => state.hover(true)}
      onPointerLeave=${() => state.hover(false)}
      >${content}</span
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
 * {{ label: string, icon: Markup, children: Markup, class?: string }}
 * props - The button's accessible name and title, its icon, the panel, and
 * the panel's classes
 * @returns {Markup} The button and its panel
 */
export const Toggletip = ({ label, icon, children, class: extra }) => {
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
      class="small icon ghost"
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
      aria-label=${label}
      class=${['toggletip', extra].filter(Boolean).join(' ')}
      popover="manual"
      hidden=${!open}
    >
      ${children}
    </div>`;
};
