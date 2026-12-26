import { Icon } from '../../components/icons.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import { html } from '../../lib/html.mjs';
import { mergeEntryName } from './merge-entry-name.mjs';

/** @import { RowProps } from './types.d.ts' */

/** Moves a waiting entry by dragging or with the arrow keys.
 * @param {RowProps} props - Entry and its place among the waiting ones */
export const Grip = ({ e, drag, index, count }) =>
  html`<${Tooltip}
    content="Drag, or press the up and down arrow keys"
    toggleOnClick=${false}
    ><button
      type="button"
      aria-label=${`Move ${mergeEntryName(e)}, ${index + 1} of ${count}`}
      class="merge-grip"
      draggable="true"
      onDragStart=${(/** @type {DragEvent} */ event) => {
        drag.current = e.id;
        event.dataTransfer?.setData('text/plain', e.id);
      }}
      onDragEnd=${() => {
        drag.current = '';
      }}
    >
      <${Icon} name="grip" /></button
  ><//>`;

/** The row moves in the page, which takes the focus off its handle.
 * @param {string} id - Moved entry */
export const focusGrip = id =>
  requestAnimationFrame(() => {
    const row = document.querySelector(`[data-row="${CSS.escape(id)}"]`);
    /** @type {HTMLElement|null|undefined} */ (
      row?.querySelector('.merge-grip')
    )?.focus();
  });
