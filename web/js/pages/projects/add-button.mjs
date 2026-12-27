import { Icon } from '../../components/icons.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The button in a list's section header that adds to it, for an owner
 * unless told who else may.
 *
 * @param {{ label: string, onClick: () => void, allowed?: boolean }} props - Its
 * text, what it opens and whether the viewer may
 * @returns {Markup} The button, or nothing
 */
export const AddButton = ({ label, onClick, allowed = isAdmin() }) =>
  allowed
    ? html`<button type="button" class="primary" onClick=${onClick}>
        <${Icon} name="plus" />${label}
      </button>`
    : null;
