import { signal } from '@preact/signals';
import { useLayoutEffect } from 'preact/hooks';

/** Dialogs on screen, the top one last. */
export const openDialogs = signal(/** @type {HTMLDialogElement[]} */ ([]));

const FIELDS = 'form :is(input, select, textarea):enabled';

/**
 * Where a dialog starts: on what asks for it, else in the first field of a
 * form, else on the title. On a touch screen a field would bring up the
 * keyboard over the dialog.
 *
 * @param {HTMLDialogElement} dialog - The dialog as it opens
 * @param {string} titleId - Its heading
 * @param {boolean} [focusTitle] - Whether to start on the heading anyway
 * @returns {void}
 */
const startIn = (dialog, titleId, focusTitle) => {
  const fields =
    focusTitle || matchMedia('(pointer: coarse)').matches
      ? []
      : Array.from(dialog.querySelectorAll(FIELDS));
  // A closed popover keeps its own start for when it opens.
  const asked = Array.from(dialog.querySelectorAll('[autofocus]')).find(
    element => !element.closest('[popover]:not(:popover-open)')
  );
  const first =
    asked ??
    fields.find(field => field.getClientRects().length > 0) ??
    dialog.querySelector(`#${CSS.escape(titleId)}`);
  /** @type {HTMLElement | null} */ (first)?.focus();
};

/**
 * Hands focus back to what opened a dialog. The entry of a menu that has
 * closed meanwhile hands it on to the menu's button.
 *
 * @param {HTMLDialogElement} dialog - Closing dialog that may still hold focus during unmount
 * @param {Element | null} opener - What had focus before
 * @returns {void}
 */
const returnFocus = (dialog, opener) => {
  const active = document.activeElement;
  if (active && active !== document.body && !dialog.contains(active)) {
    return;
  }
  const menu = opener?.closest('[popover]:not(:popover-open)');
  const target = menu
    ? document.querySelector(`[aria-controls="${CSS.escape(menu.id)}"]`)
    : opener;
  /** @type {HTMLElement | null} */ (target)?.focus({ preventScroll: true });
};

/** @param {{current:HTMLDialogElement|null}} ref - Dialog
 * @param {boolean} open - Requested state
 * @param {string} titleId - Title target
 * @param {boolean} [focusTitle] - Start on the heading */
export const useModalFocus = (ref, open, titleId, focusTitle) => {
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!open || !dialog?.isConnected || dialog.open) {
      return undefined;
    }
    const opener = document.activeElement;
    dialog.showModal();
    openDialogs.value = [...openDialogs.value, dialog];
    startIn(dialog, titleId, focusTitle);
    return () => {
      openDialogs.value = openDialogs.value.filter(item => item !== dialog);
      dialog.close();
      returnFocus(dialog, opener);
    };
  }, [open]);
};
