import { useLayoutEffect, useRef, useState } from 'preact/hooks';
/** @import {Props} from '../components/bulk-action-bar.mjs' */
/** @param {KeyboardEvent} event - Page shortcut
 * @param {{current:HTMLElement|null}} root - Active bar
 * @returns {boolean} Whether the check passes for active bar.
 */
function ignoreShortcut(event, root) {
  if (
    !root.current?.isConnected ||
    event.defaultPrevented ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    [...document.querySelectorAll('dialog[open]')].some(
      dialog => !dialog.contains(root.current)
    )
  ) {
    return true;
  }
  const target = /** @type {HTMLElement} */ (event.target);
  if (
    target.closest?.(
      'textarea,select,input:not([type=checkbox]),[contenteditable=true]'
    )
  ) {
    return true;
  }
  return !ownsKey(root.current, target);
}

/** With several bars, a key belongs to the innermost list that holds it.
 * @param {HTMLElement} bar - This bar
 * @param {Node} target - Where the key was pressed
 * @returns {boolean} Whether this bar acts on it */
function ownsKey(bar, target) {
  const bars = [...document.querySelectorAll('.bulk-bar')];
  if (bars.length < 2) {
    return true;
  }
  const scope = bar.parentElement;
  return Boolean(
    scope?.contains(target) &&
    !bars.some(
      other =>
        other.parentElement !== scope &&
        scope.contains(other) &&
        other.parentElement?.contains(target)
    )
  );
}
/** @param {ReturnType<typeof useNavigation>} nav - Menu focus
 * @param {Props} props - Selection
 * @param {boolean} disabled - Action or dialog in progress
 * @param {(value:boolean)=>void} confirm - Open deletion */
export function useShortcuts(
  { root, trigger, open, show },
  { clear, remove, count },
  disabled,
  confirm
) {
  useLayoutEffect(() => {
    /** @param {KeyboardEvent} event - Page shortcut */
    function key(event) {
      if (disabled || ignoreShortcut(event, root)) {
        return;
      }
      if (event.key === 'Escape') {
        if (open) {
          show(false);
          trigger.current?.focus();
        } else {
          clear();
        }
      } else if (event.key === 'Delete' && count && remove) {
        show(false);
        confirm(true);
      } else {
        return;
      }
      event.preventDefault();
    }
    /** @param {Event} e - Click or focus leaving the bar */
    function outside(e) {
      if (!root.current?.contains(/** @type {Node} */ (e.target))) {
        show(false);
      }
    }
    document.addEventListener('keydown', key);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('keydown', key);
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  });
}

/** @import { RefObject } from 'preact' */
/** @import { Dispatch, StateUpdater } from 'preact/hooks' */
/**
 * Coordinates trigger focus and arrow navigation.
 * @returns {{ root: RefObject<HTMLDivElement | null>; trigger: RefObject<HTMLButtonElement | null>; last: RefObject<boolean>; navigate: (e: KeyboardEvent) => void; open: boolean; show: Dispatch<StateUpdater<boolean>> }} The root, trigger, last and navigate.
 */
export function useNavigation() {
  const [open, show] = useState(false);
  const root = useRef(/** @type {HTMLDivElement|null} */ (null));
  const trigger = useRef(/** @type {HTMLButtonElement|null} */ (null));
  const last = useRef(false);

  /**
   * Returns the current menu's keyboard stops.
   * @returns {HTMLButtonElement[]} Returns the current menu's keyboard stops.
   */
  const buttons = () =>
    Array.from(root.current?.querySelectorAll('button[role=menuitem]') ?? [])
      .filter(b => b.getClientRects().length)
      .map(b => /** @type {HTMLButtonElement} */ (b));
  useLayoutEffect(() => {
    if (open) {
      buttons()
        .at(last.current ? -1 : 0)
        ?.focus();
    }
  }, [open]);
  /** @param {KeyboardEvent} e - Arrow navigation */
  function navigate(e) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
      return;
    }
    e.preventDefault();
    last.current = ['ArrowUp', 'End'].includes(e.key);
    if (!open) {
      show(true);
      return;
    }
    const items = buttons();
    const i = items.indexOf(
      /** @type {HTMLButtonElement} */ (document.activeElement)
    );
    const edge = e.key === 'Home' ? 0 : -1;
    const index =
      e.key === 'Home' || e.key === 'End'
        ? edge
        : (i + (last.current ? -1 : 1)) % items.length;
    items.at(index)?.focus();
  }
  return { root, trigger, last, navigate, open, show };
}
