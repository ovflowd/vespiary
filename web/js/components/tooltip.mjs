import { cloneElement, isValidElement, toChildArray } from 'preact';
import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'preact/hooks';

import { classes, html, wordsOf } from '../lib/html.mjs';
import { alongMenu, InMenu, picksEntry } from '../lib/menu.mjs';
import {
  triggerHandlers,
  useDismiss,
  useOpen,
  usePlacement,
} from './overlay.mjs';

export { usePlacement } from './overlay.mjs';
export { placeTooltip } from './tooltip-placement.mjs';

/** @import { RefCallback, RefObject, VNode } from 'preact' */
/** @import { Markup } from '../types.d.ts' */

/** Elements the keyboard reaches because they do something. */
const CONTROLS = new Set(['a', 'button', 'input', 'select', 'textarea']);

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
 * Whether a trigger is text to read. It takes no Tab stop: a list of them
 * would put dozens of stops without an action between two buttons.
 *
 * @param {VNode<any>} element - The trigger
 * @returns {boolean} True for a plain element without an action of its own
 */
const isText = ({ type, props }) =>
  typeof type === 'string' &&
  !CONTROLS.has(type) &&
  (!props.role || props.role === 'img') &&
  !props.onClick &&
  !props.onKeyDown;

/**
 * What takes a trigger's Tab stop away, if it is only text.
 *
 * @param {VNode<any>} element - The trigger
 * @param {boolean} [focusable] - Whether it keeps its stop all the same
 * @returns {Record<string, undefined>} The props to change
 */
const tabStop = (element, focusable) =>
  !focusable && isText(element) && Number(element.props.tabindex) === 0
    ? { tabindex: undefined }
    : {};

/**
 * Whether a description only repeats the name of what it describes, which a
 * screen reader would then say twice.
 *
 * @param {Markup} description - The tooltip's text
 * @param {Record<string, any>} own - The trigger's props
 * @returns {boolean} True when it adds nothing
 */
const repeatsName = (description, own) => {
  const said = wordsOf(description);
  const name = own['aria-label'] ?? wordsOf(own.children);
  return Boolean(said) && name.toLowerCase().startsWith(said.toLowerCase());
};

/** @param {Record<string, any>} own - Trigger props
 * @param {Markup} body - Tooltip text
 * @param {string} id - Tooltip element ID
 * @returns {string|undefined} Accessible descriptions of the trigger */
const describedBy = (own, body, id) =>
  [own['aria-describedby'], body && !repeatsName(body, own) && id]
    .filter(Boolean)
    .join(' ') || undefined;

/**
 * A short text about an element, shown next to it while the pointer is over
 * it or the keyboard moves to it. A tap can toggle it on touch screens unless
 * the trigger has its own action. The element names
 * the tooltip with `aria-describedby`, so screen readers read the text as its
 * description, open or not, unless it repeats the name. The tooltip sits in
 * the top layer, out of the page's flow, so it never moves the layout, and
 * stays inside the viewport.
 *
 * @param {{ content: Markup, children: Markup, toggleOnClick?: boolean, consumeEscape?: boolean, preferBelow?: boolean, description?: Markup, focusable?: boolean, selectable?: boolean }}
 * props - The text, optional closed description, click behavior, whether
 * text keeps its Tab stop or can be selected in the tooltip, and its trigger
 * @returns {Markup} The element and its tooltip
 */
export const Tooltip = ({
  content,
  children,
  toggleOnClick = true,
  consumeEscape,
  description = content,
  preferBelow,
  focusable,
  selectable,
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
  /** @param {FocusEvent} event - Focus leaving the trigger or selectable text */
  const leaveFocus = event => {
    const next = /** @type {Node | null} */ (event.relatedTarget);
    if (!tip.current?.contains(next) && !anchor.current?.contains(next)) {
      state.close();
    }
  };

  const bubble = html`<span
    ref=${tip}
    id=${id}
    role="tooltip"
    data-placement=${preferBelow ? 'below' : undefined}
    class="tooltip"
    tabindex=${selectable ? -1 : undefined}
    onFocusOut=${selectable ? leaveFocus : undefined}
    popover="manual"
    hidden=${!state.open}
    onPointerEnter=${state.enterTip}
    onPointerLeave=${state.leave}
    ><span class="tooltip-body">${body}</span></span
  >`;
  // Trees and listboxes only permit items as direct children.
  const inside = own.role === 'treeitem' || own.role === 'option';
  const handlers = triggerHandlers(state, toggleOnClick);
  const trigger = cloneElement(element, {
    ...chain(own, selectable ? { ...handlers, onBlur: leaveFocus } : handlers),
    'aria-describedby': describedBy(own, body, id),
    ...tabStop(element, focusable),
    ...(inside && { children: [own.children, bubble] }),
  });
  return inside ? trigger : html`${trigger}${bubble}`;
};

/**
 * Treat focus moving between a preview's trigger and panel as internal.
 * @param {ReturnType<typeof useOpen>} state - The preview's state
 * @param {RefObject<HTMLElement | null>} anchor - The trigger
 * @param {RefObject<HTMLElement | null>} tip - The panel
 * @returns {{
 * trigger: Omit<ReturnType<typeof triggerHandlers>, 'onBlur'> & {
 * onBlur: (event: FocusEvent) => void
 * },
 * panel: {
 * onPointerEnter: () => void, onPointerLeave: () => void,
 * onFocusIn: () => void, onFocusOut: (event: FocusEvent) => void
 * }
 * }} Events on both sides of the focus boundary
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
 * @param {{ preview?: string, disabled?: boolean, menu?: boolean }} options - Preview text, disabled state and whether it holds a menu's entries
 * @param {RefObject<HTMLElement | null>} anchor - The trigger
 * @param {RefObject<HTMLElement | null>} tip - The panel
 * @returns {{ open: boolean; close: () => void; events: { trigger: Omit<ReturnType<typeof triggerHandlers>, "onBlur"> & { onBlur: (event: FocusEvent) => void }; panel: { onPointerEnter: () => void; onPointerLeave: () => void; onFocusIn: () => void; onFocusOut: (event: FocusEvent) => void } } } | { open: boolean; close: () => void; events: { trigger: { onClick: () => void; onBlur: (event: FocusEvent) => void; onKeyDown: (event: KeyboardEvent) => false | void | undefined }; panel: { onClick: (event: MouseEvent) => false | void | undefined; onFocusOut: (event: FocusEvent) => void; onKeyDown: (event: KeyboardEvent) => false | void | undefined } } }} The open, close, state and anchor.
 */
const useToggletip = ({ preview, disabled, menu }, anchor, tip) => {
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
  /**
   * Toggles a panel that opens only on activation.
   * @returns {void} No return value.
   */
  const toggle = () => setActivated(!open);
  /** @param {FocusEvent} event - Focus going to a control behind the panel */
  const leave = event => {
    const next = /** @type {Node | null} */ (event.relatedTarget);
    if (
      next &&
      !anchor.current?.contains(next) &&
      !tip.current?.contains(next)
    ) {
      setActivated(false);
    }
  };
  if (preview) {
    return { open, close, events: previewHandlers(state, anchor, tip) };
  }
  /**
   * @param {KeyboardEvent} event - A key on the menu or its button
   * @returns {false | void | undefined} False when the menu handled the key, otherwise no value.
   */
  const onKeyDown = event => menu && open && alongMenu(event, tip.current);
  /**
   * @param {MouseEvent} event - A click in the panel
   * @returns {false | void | undefined} False when the menu handled the click, otherwise no value.
   */
  const pick = event => menu && picksEntry(event) && close();
  const events = {
    trigger: { onClick: toggle, onBlur: leave, onKeyDown },
    panel: { onClick: pick, onFocusOut: leave, onKeyDown },
  };
  return { open, close, events };
};

/**
 * A button that opens a small panel beside it, for content a tooltip cannot
 * hold, such as buttons. The keyboard can tab into it, and Escape closes
 * it and returns focus to the trigger. A preview also opens on hover
 * and focus. With `closeOnSelect` the panel is a menu: its entries stand
 * under each other with an icon and words, the arrow keys move along them,
 * and picking one closes it.
 *
 * @param
 * {{ label: string, icon: Markup, children: Markup | ((close:()=>void)=>Markup), class?: string, closeOnSelect?: boolean, triggerClass?: string, disabled?: boolean, alignEnd?: boolean, preview?: string, tooltip?: boolean | string, triggerProps?: Record<string, any> }}
 * props - The button's accessible name and title, its icon, the panel, and
 * the panel's classes and an accessible description when it previews on hover and focus.
 * A trigger that shows its label as text turns `tooltip` off, and one that
 * does more than open the panel says so in it. `triggerProps` adds to the
 * button, whose own `onKeyDown` runs before the one given here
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
  tooltip = true,
  triggerProps,
}) => {
  const id = `toggletip-${useId()}`;
  const anchor = useRef(/** @type {HTMLElement | null} */ (null));
  const tip = useRef(/** @type {HTMLElement | null} */ (null));
  const { open, close, events } = useToggletip(
    { preview, disabled, menu: closeOnSelect },
    anchor,
    tip
  );
  const { onKeyDown, ...attributes } = triggerProps ?? {};
  const hint = typeof tooltip === 'string' ? tooltip : tooltip && label;
  const button = html`<button
    ref=${anchor}
    type="button"
    class=${triggerClass ?? 'small icon ghost'}
    aria-label=${label}
    aria-expanded=${open ? 'true' : 'false'}
    aria-controls=${id}
    disabled=${disabled}
    aria-describedby=${preview ? `${id}-description` : undefined}
    ...${events.trigger}
    ...${attributes}
    ...${onKeyDown && chain(events.trigger, { onKeyDown })}
  >
    ${icon}
  </button>`;
  return html`${preview ? button : html`<${Tooltip} content=${!open && hint} toggleOnClick=${false}>${button}<//>`}
    ${preview ? html`<span id=${`${id}-description`} hidden>${preview}</span>` : null}
    <div
      ref=${tip}
      id=${id}
      role="group"
      aria-label=${label}
      ...${events.panel}
      class=${classes('toggletip', closeOnSelect && 'menu', extra)}
      data-align-end=${alignEnd ? 'true' : undefined}
      popover="manual"
      hidden=${!open}
    >
      <${InMenu.Provider} value=${Boolean(closeOnSelect)}>
        ${typeof children === 'function' ? children(close) : children}
      <//>
    </div>`;
};

/**
 * @param {HTMLElement} node - Single-line label
 * @param {(clipped:boolean)=>void} report - Update when available width changes
 * @returns {()=>void} Stop observing the label
 */
const observeWidth = (node, report) => {
  /**
   * Compare the full line with the space left by adjacent icons.
   * @returns {void} No return value.
   */
  const measure = () => report(node.scrollWidth > node.clientWidth);
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(node);
  return () => observer.disconnect();
};

/**
 * Remeasure when content changes even if the column stays the same width.
 * @param {string} value - Text being measured
 * @returns {[RefCallback<HTMLElement>, boolean]} Label ref and overflow state
 */
export const useTruncated = value => {
  const [clipped, setClipped] = useState(false);
  const ref = useCallback(
    /**
     * @param {HTMLElement|null} node - Label
     * @returns {(() => void) | undefined} The cleanup callback when an action is registered.
     */ node => {
      if (!node) {
        return undefined;
      }
      return observeWidth(node, setClipped);
    },
    [value]
  );
  return [ref, clipped];
};
