import { useLayoutEffect, useRef } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { Disclosure } from './disclosure.mjs';
import { Card } from './ui/card.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @typedef {{ref:string, reason?:string}} BulkResult */

/**
 * @param {{label:string,verb:string,results:BulkResult[],dismiss:()=>void}} props - Latest bulk outcome
 * @returns {Markup} Outcome with visible refusals and a disclosure for completed items
 */
export function BulkResults({ label, verb, results, dismiss }) {
  const details = useRef(/** @type {HTMLDetailsElement | null} */ (null));
  useLayoutEffect(() => {
    if (details.current) {
      details.current.open = false;
    }
  }, [results]);

  const skipped = results.filter(({ reason }) => reason);
  const completed = results.filter(({ reason }) => !reason);
  const summary = [
    skipped.length && `${skipped.length} skipped`,
    completed.length && `${completed.length} ${verb}`,
  ]
    .filter(Boolean)
    .join(' · ');
  const announcement = [
    summary,
    ...skipped.map(({ ref, reason }) => `${ref}: ${reason}`),
  ].join('. ');

  return html`<div class="sr-only" role="status">${announcement}</div>
    ${
      results.length > 0 &&
      html`<${Card} label=${label}>
        ${
          skipped.length > 0 &&
          html`<ul class="small break-anywhere">
            ${skipped.map(({ ref, reason }) => html`<li key=${ref}><strong>${ref}</strong> Skipped — ${reason}</li>`)}
          </ul>`
        }
        <div class="row between bulk-results-summary">
          ${
            completed.length
              ? html`<${Disclosure}
                  class="spacer"
                  label=${summary}
                  boxRef=${details}
                >
                  <ul>
                    ${completed.map(({ ref }) => html`<li key=${ref}>${ref}</li>`)}
                  </ul>
                <//>`
              : html`<strong class="small">${summary}</strong>`
          }
          <${IconButton}
            label="Dismiss results"
            icon="close"
            onClick=${dismiss}
          />
        </div>
      <//>`
    }`;
}
