import { useRef, useState } from 'preact/hooks';

import { SearchField } from '../../components/fields/search-field.mjs';
import { SkeletonText } from '../../components/skeleton.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { html } from '../../lib/html.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @typedef {{ items: any[], more: boolean }} Found */

/** The rows of a page of jobs or tasks. */
export const PICKER_PAGE = 8;

/**
 * A search over a long list, a page at a time, with an action on each row.
 *
 * @param {{ label: string, placeholder: string, load: (q: string, page: number, signal: AbortSignal) => Promise<Found>, row: (item: any) => Markup, empty: string }}
 * props - The search field, how to read a page, how a row looks, and what to
 * say without one
 * @returns {Markup} The search and its results
 */
export const Picker = ({ label, placeholder, load, row, empty }) => {
  const [{ q, page }, setAsked] = useState({ q: '', page: 1 });
  const resource = useResource(signal => load(q, page, signal), [q, page]);
  // Kept while the next page loads, or the dialog would jump.
  const last = useRef(/** @type {Found | undefined} */ (undefined));
  last.current = resource.data ?? last.current;
  const found = last.current;
  /**
   * @param {number} next - A page
   * @returns {void}
   */
  const turn = next => setAsked({ q, page: next });

  return html`<div class="task-picker">
    <${SearchField}
      label=${label}
      placeholder=${placeholder}
      value=${q}
      maxLength=${200}
      onChange=${(/** @type {string} */ text) => setAsked({ q: text, page: 1 })}
    />
    <${ErrorNotice} error=${resource.error} retry=${resource.reload} />
    ${!found && resource.loading && html`<${SkeletonText} />`}
    ${found?.items.length === 0 && html`<p class="muted small">${empty}</p>`}
    <ul class="task-rows" aria-busy=${resource.loading}>
      ${found?.items.map(row)}
    </ul>
    ${
      (page > 1 || found?.more) &&
      html`<div class="row control-row" data-size="small">
        <button
          type="button"
          disabled=${page === 1}
          onClick=${() => turn(page - 1)}
        >
          Previous
        </button>
        <span class="muted small">Page ${page}</span>
        <button
          type="button"
          disabled=${!found?.more}
          onClick=${() => turn(page + 1)}
        >
          Next
        </button>
      </div>`
    }
  </div>`;
};
