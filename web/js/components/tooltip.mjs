import { cloneElement, isValidElement, toChildArray } from 'preact';
import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { positionOverlay, scrollParents } from './tooltip-placement.mjs';

export { placeTooltip } from './tooltip-placement.mjs';

/** @import { RefObject } from 'preact' */
/** @import { Markup } from '../types.d.ts' */

/**
 * How long a tooltip stays once the pointer leaves its trigger, so the
 * pointer can move onto the tooltip without it going away (WCAG 1.4.13).
 */
const HIDE_DELAY_MS = 150;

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
    const options = { capture: true, passive: true };
    /** @param {Event} event - Scrolling inside a long tip keeps it open. */
    const scroll = event => {
      if (!tooltip) {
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
const useDismiss = (open, close, anchor, { tip, consumeEscape = true }) => {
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
 * @returns The open state and its handlers
 */
const useOpen = (anchor, tip, interactive = false) => {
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
 * @param {{ content: Markup, children: Markup, toggleOnClick?: boolean, consumeEscape?: boolean, preferBelow?: boolean, description?: Markup }}
 * props - The text, optional closed description, click behavior and the one
 * element it is about: focusable, like a button, so the keyboard reaches it
 * @returns {Markup} The element and its tooltip
 */
export const Tooltip = ({
  content,
  children,
  toggleOnClick = true,
  consumeEscape,
  description = content,
  preferBelow,
}) => {
  const id = `tip-${useId()}`;
  const anchor = useRef(/** @type {HTMLElement | null} */ (null));
  const tip = useRef(/** @type {HTMLElement | null} */ (null));
  const state = useOpen(anchor, tip);
  usePlacement(state.open, state.close, anchor, tip);
  useDismiss(state.open, state.close, anchor, { tip, consumeEscape });

  const [element] = toChildArray(children);
  if (!content || !isValidElement(element)) {
    return children;
  }

  const own = /** @type {Record<string, any>} */ (element.props);
  const body = state.open ? content : description;
  const described = [own['aria-describedby'], body && id]
    .filter(Boolean)
    .join(' ');

  const bubble = html`<span
    ref=${tip}
    id=${id}
    role="tooltip"
    data-placement=${preferBelow ? 'below' : undefined}
    class="tooltip"
    popover="manual"
    hidden=${!state.open}
    onPointerEnter=${state.enterTip}
    onPointerLeave=${state.leave}
    ><span class="tooltip-body">${body}</span></span
  >`;
  // Trees and listboxes only permit items as direct children.
  const inside = own.role === 'treeitem' || own.role === 'option';
  const trigger = cloneElement(element, {
    ...chain(own, triggerHandlers(state, toggleOnClick)),
    'aria-describedby': described || undefined,
    ...(inside && { children: [own.children, bubble] }),
  });
  return inside ? trigger : html`${trigger}${bubble}`;
};

/**
 * Treat focus moving between a preview's trigger and panel as internal.
 * @param {ReturnType<typeof useOpen>} state - The preview's state
 * @param {RefObject<HTMLElement | null>} anchor - The trigger
 * @param {RefObject<HTMLElement | null>} tip - The panel
 * @returns The trigger and panel events
 */
const previewHandlers = (state, anchor, tip) => {
  /** @param {FocusEvent} event - Focus moving from the trigger or panel */
  const blur = event => {
    const next = /** @type {Node | null} */ (event.relatedTarget);
    if (!anchor.current?.contains(next) && !tip.current?.contains(next)) {
      state.close();
    }
  };
  return {
    trigger: { ...triggerHandlers(state, true), onBlur: blur },
    panel: {
      onPointerEnter: state.enterTip,
      onPointerLeave: state.leave,
      onFocusIn: state.enterTip,
      onFocusOut: blur,
    },
  };
};

/**
 * Open state, controls and hover events of a toggletip.
 * @param {{ preview?: string, disabled?: boolean }} options - Preview text and disabled state
 * @param {RefObject<HTMLElement | null>} anchor - The trigger
 * @param {RefObject<HTMLElement | null>} tip - The panel
 * @returns The open state, its controls and a preview's events
 */
const useToggletip = ({ preview, disabled }, anchor, tip) => {
  const state = useOpen(anchor, tip, true);
  const [activated, setActivated] = useState(false);
  const open = !disabled && (preview ? state.open : activated);
  useLayoutEffect(() => {
    if (disabled) {
      setActivated(false);
    }
  }, [disabled]);
  /** Closes the panel and restores its trigger's focus. */
  const close = () => {
    if (preview) {
      state.close();
    } else {
      if (tip.current?.contains(document.activeElement)) {
        anchor.current?.focus();
      }
      setActivated(false);
    }
  };
  usePlacement(open, close, anchor, tip);
  useDismiss(open, close, anchor, { tip });
  /** Toggles a panel that opens only on activation. */
  const toggle = () => setActivated(!open);
  const previewEvents = preview ? previewHandlers(state, anchor, tip) : null;
  return { open, close, toggle, previewEvents };
};

/**
 * A button that opens a small panel beside it, for content a tooltip cannot
 * hold, such as buttons. The keyboard can tab into it, and Escape closes
 * it and returns focus to the trigger. A preview also opens on hover
 * and focus.
 *
 * @param
 * {{ label: string, icon: Markup, children: Markup | ((close:()=>void)=>Markup), class?: string, closeOnSelect?: boolean, triggerClass?: string, disabled?: boolean, alignEnd?: boolean, preview?: string }}
 * props - The button's accessible name and title, its icon, the panel, and
 * the panel's classes and an accessible description when it previews on hover and focus
 * @returns {Markup} The button and its panel
 */
export const Toggletip = ({
  label,
  icon,
  children,
  class: extra,
  closeOnSelect,
  triggerClass,
  disabled,
  alignEnd,
  preview,
}) => {
  const id = `toggletip-${useId()}`;
  const anchor = useRef(/** @type {HTMLElement | null} */ (null));
  const tip = useRef(/** @type {HTMLElement | null} */ (null));
  const { open, close, toggle, previewEvents } = useToggletip(
    { preview, disabled },
    anchor,
    tip
  );
  const button = html`<button
    ref=${anchor}
    type="button"
    class=${triggerClass ?? 'small icon ghost'}
    aria-label=${label}
    aria-expanded=${open ? 'true' : 'false'}
    aria-controls=${id}
    disabled=${disabled}
    aria-describedby=${preview ? `${id}-description` : undefined}
    ...${previewEvents?.trigger ?? { onClick: toggle }}
  >
    ${icon}
  </button>`;
  return html`${preview ? button : html`<${Tooltip} content=${!open && label} toggleOnClick=${false}>${button}<//>`}
    ${preview ? html`<span id=${`${id}-description`} hidden>${preview}</span>` : null}
    <div
      ref=${tip}
      id=${id}
      role="group"
      onClick=${closeOnSelect ? close : undefined}
      aria-label=${label}
      ...${previewEvents?.panel}
      class=${['toggletip', extra].filter(Boolean).join(' ')}
      data-align-end=${alignEnd ? 'true' : undefined}
      popover="manual"
      hidden=${!open}
    >
      ${typeof children === 'function' ? children(close) : children}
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
