import { useLayoutEffect, useRef } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { openDialogs } from '../lib/use-modal-focus.mjs';
import { usePrefixedId } from '../lib/use-prefixed-id.mjs';
import { FormActions } from './fields/form-actions.mjs';
import { positionOverlay } from './tooltip-placement.mjs';

/** @import { ConfirmRequest } from './dialog.mjs' */
/** @import { Markup } from '../types.d.ts' */

/**
 * A menu closes when an entry is chosen. Its button stays in place.
 * @param {Element|null} source - Control that requested the decision
 * @returns {HTMLElement|null} Visible anchor
 */
const anchorFor = source => {
  const menu = source?.closest('.toggletip.menu');
  if (menu) {
    return document.querySelector(`[aria-controls="${CSS.escape(menu.id)}"]`);
  }
  return source instanceof HTMLElement && source !== document.body
    ? source
    : null;
};

/**
 * Keep the question inside the active modal's focus boundary and outside its form.
 * @param {HTMLElement} panel - Native popover
 * @param {ConfirmRequest} request - Pending decision
 * @param {()=>void} cancel - Decline on dismissal
 * @returns {()=>void} Release the anchor and restore focus
 */
function showQuestion(panel, request, cancel) {
  const anchor = anchorFor(request.source);
  const modal = openDialogs.peek().findLast(dialog => dialog.matches(':modal'));
  modal?.append(panel);
  modal?.addEventListener('close', cancel);
  anchor?.setAttribute('data-confirm-anchor', '');
  panel.showPopover({ source: anchor ?? undefined });
  const fallback =
    anchor && !CSS.supports('position-try-fallbacks: flip-block');
  /** Keep older engines aligned as the user scrolls. */
  const place = () => {
    if (anchor) {
      positionOverlay(anchor, panel, [], cancel);
    }
  };
  if (fallback) {
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
  }
  return () => {
    window.removeEventListener('resize', place);
    window.removeEventListener('scroll', place, true);
    anchor?.removeAttribute('data-confirm-anchor');
    modal?.removeEventListener('close', cancel);
    if (panel.matches(':popover-open')) {
      panel.hidePopover();
    }
    if (
      document.activeElement === document.body ||
      panel.contains(document.activeElement)
    ) {
      anchor?.focus({ preventScroll: true });
    }
  };
}

/**
 * @param {{request:ConfirmRequest,finish:(ok:boolean)=>void}} props - A single question and its answer
 * @returns {Markup} A decision beside the initiating control
 */
export function ConfirmPopover({ request, finish }) {
  const ref = useRef(/** @type {HTMLElement|null} */ (null));
  const id = usePrefixedId('question');
  useLayoutEffect(() => {
    const panel = ref.current;
    if (!panel?.isConnected) {
      return;
    }
    const cleanup = showQuestion(panel, request, () => finish(false));
    return () => {
      cleanup();
      finish(false);
    };
  }, [request]);
  return html`<div
    id=${id}
    ref=${ref}
    class="confirm-popover"
    popover="auto"
    onBeforeToggle=${(/** @type {ToggleEvent} */ event) => event.newState === 'closed' && finish(false)}
    onKeyDown=${(/** @type {KeyboardEvent} */ event) => event.key === 'Escape' && event.stopPropagation()}
    role=${request.danger ? 'alertdialog' : 'dialog'}
    aria-labelledby=${`${id}-label`}
  >
    <strong id=${`${id}-label`}>${request.title}</strong>
    <${FormActions}>
      <button
        type="button"
        autofocus
        popovertarget=${id}
        popovertargetaction="hide"
      >
        Cancel
      </button>
      <button
        type="button"
        class=${request.danger ? 'danger solid' : 'primary'}
        onClick=${() => finish(true)}
      >
        ${request.confirmLabel ?? 'Confirm'}
      </button>
    <//>
  </div>`;
}
