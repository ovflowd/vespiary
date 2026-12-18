import { Icon } from '../../components/icons.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The button above a list that adds to it, for an owner: nobody else may
 * add projects or remotes.
 *
 * @param {{ label: string, onClick: () => void }} props - Its text and what
 * it opens
 * @returns {Markup} The button's row, or nothing
 */
export const AddButton = ({ label, onClick }) =>
  isAdmin()
    ? html`<div class="row">
        <button type="button" class="primary" onClick=${onClick}>
          <${Icon} name="plus" />${label}
        </button>
      </div>`
    : null;
