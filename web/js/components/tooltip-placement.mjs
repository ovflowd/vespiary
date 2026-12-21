/** Space between a tooltip and its trigger, in CSS pixels. */
const GAP = 6;

/** The closest a tooltip comes to the edge of the viewport, in CSS pixels. */
const MARGIN = 8;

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
 * @param {{ width: number, height: number, x?:number, y?:number }} viewport - Visible bounds
 * @returns {{ top: number, left: number } | null} The tooltip's top left
 * corner, or null when the trigger is out of view
 */
export const placeTooltip = (anchor, size, { width, height, x = 0, y = 0 }) => {
  const right = x + width;
  const bottom = y + height;
  if (
    anchor.bottom <= y ||
    anchor.right <= x ||
    anchor.top >= bottom ||
    anchor.left >= right
  ) {
    return null;
  }

  const above = anchor.top - GAP - size.height;
  const below = anchor.bottom + GAP;
  const fitsAbove = above >= y + MARGIN;
  const fitsBelow = below + size.height <= bottom - MARGIN;
  const roomierAbove = anchor.top - y > bottom - anchor.bottom;
  const top = fitsAbove || (!fitsBelow && roomierAbove) ? above : below;
  const left = anchor.left + anchor.width / 2 - size.width / 2;

  return {
    top: clamp(top, y + MARGIN, bottom - MARGIN - size.height),
    left: clamp(left, x + MARGIN, right - MARGIN - size.width),
  };
};

/**
 * Intersect scrollports, skipping overflow-hidden wrappers like ellipsized labels.
 * @param {HTMLElement} trigger - Active anchor
 * @returns {HTMLElement[]} Panels whose scrolling can hide the trigger
 */
export const scrollParents = trigger => {
  const panels = [];
  for (
    let node = trigger.parentElement;
    node && node !== document.body;
    node = node.parentElement
  ) {
    const style = getComputedStyle(node);
    if (
      style.overflow.includes('scroll') ||
      (style.overflow.includes('auto') &&
        (node.scrollHeight > node.clientHeight ||
          node.scrollWidth > node.clientWidth))
    ) {
      panels.push(node);
    }
    if (
      node.matches('dialog[open]') ||
      (node.popover && node.matches(':popover-open'))
    ) {
      break;
    }
  }
  return panels;
};

/**
 * @param {HTMLElement[]} panels - Scroll ancestors
 * @returns Visible area in fixed coordinates, excluding scrollbars
 */
const visibleBounds = panels => {
  const root = document.documentElement;
  const view = window.visualViewport;
  let x = view?.offsetLeft ?? 0;
  let y = view?.offsetTop ?? 0;
  let right = Math.min(root.clientWidth, x + (view?.width ?? root.clientWidth));
  let bottom = Math.min(
    root.clientHeight,
    y + (view?.height ?? root.clientHeight)
  );
  for (const panel of panels) {
    const box = panel.getBoundingClientRect();
    const left = box.left + panel.clientLeft;
    const top = box.top + panel.clientTop;
    x = Math.max(x, left);
    y = Math.max(y, top);
    right = Math.min(right, left + panel.clientWidth);
    bottom = Math.min(bottom, top + panel.clientHeight);
  }
  return { x, y, width: right - x, height: bottom - y };
};

/**
 * Measure after wrapping so flipping uses the actual height.
 * @param {HTMLElement} trigger - Active anchor
 * @param {HTMLElement} element - Open overlay
 * @param {HTMLElement[]} panels - Scroll ancestors
 * @param {()=>void} close - Dismiss when the anchor leaves the visible area
 */
export const positionOverlay = (trigger, element, panels, close) => {
  // A panel shown as a bottom sheet is placed by its own media query.
  const sheet = element.dataset.sheet;
  if (sheet && window.matchMedia(sheet).matches) {
    return;
  }
  const tooltip = element.getAttribute('role') === 'tooltip';
  const bounds = visibleBounds(panels);
  const box = trigger.getBoundingClientRect();
  if (tooltip) {
    const room =
      Math.max(box.top - bounds.y, bounds.y + bounds.height - box.bottom) -
      MARGIN -
      GAP;
    const width = bounds.width - MARGIN * 2;
    if (room < 32 || width < 48) {
      close();
      return;
    }
    element.style.setProperty('--tooltip-width', `${width}px`);
    element.style.setProperty('--tooltip-height', `${room}px`);
  }
  const size = element.getBoundingClientRect();
  const spot = placeTooltip(box, size, bounds);
  if (!spot) {
    close();
    return;
  }

  element.style.setProperty('--tooltip-top', `${spot.top}px`);
  element.style.setProperty('--tooltip-left', `${spot.left}px`);
  if (tooltip) {
    element.dataset.side = spot.top < box.top ? 'above' : 'below';
    const arrow = clamp(
      box.left + box.width / 2 - spot.left,
      8,
      size.width - 8
    );
    element.style.setProperty('--tooltip-arrow', `${arrow}px`);
  }
};
