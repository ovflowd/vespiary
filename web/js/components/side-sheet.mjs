import { classes, html } from '../lib/html.mjs';
import { Modal } from './dialog.mjs';

/** @import {Markup} from '../types.d.ts' */

/**
 * A dock beside the page that becomes a full-height modal on narrow screens.
 *
 * @param {{side?: 'left' | 'right', narrow: boolean, open: boolean, title: string, onClose: () => void, children: Markup, slot?: {current: HTMLElement | null}, labelledBy?: string, dockClass?: string, actions?: Markup, focusClose?: boolean}} props
 * - Layout, dialog controls and content. Left and right map to inline start
 * and inline end respectively so the sheet follows the document direction.
 * @returns {Markup} The sheet
 */
export const SideSheet = ({
  side = 'left',
  narrow,
  open,
  title,
  onClose,
  children,
  slot,
  labelledBy,
  dockClass,
  actions,
  focusClose,
}) =>
  narrow
    ? html`<${Modal}
        open=${open}
        title=${title}
        onClose=${onClose}
        actions=${actions}
        focusClose=${focusClose}
        class=${`chat-sheet sheet-${side}`}
        >${children}<//
      >`
    : html`<div
        class=${`chat-slot sheet-${side}`}
        ref=${slot}
        inert=${!open}
        data-open=${String(open)}
      >
        <aside
          class=${classes('chat-dock', dockClass)}
          aria-labelledby=${labelledBy}
          aria-label=${labelledBy ? undefined : title}
        >
          ${children}
        </aside>
      </div>`;
