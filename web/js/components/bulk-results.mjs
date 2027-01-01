import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { approvalPath } from '../lib/approvals.mjs';
import { plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { focusPageTitle } from '../lib/page-focus.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { Disclosure } from './disclosure.mjs';
import { Icon } from './icons.mjs';
import { TruncatedText } from './truncated-text.mjs';
import { Badge } from './ui/badge.mjs';
import { Card } from './ui/card.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @typedef {{ref?:string,job?:string,title:string,icon:string,reason?:string}} BulkResult */

/**
 * @param {{items:BulkResult[],verb:string}} props - Items in one outcome group
 * @returns {Markup} Links back to the affected requests and jobs
 */
function ResultRows({ items, verb }) {
  if (!items.length) {
    return null;
  }
  return html`<ul class="bulk-result-list small" role="list">
    ${items.map(
      ({ ref, job, title, icon, reason }) =>
        html` <li key=${ref ?? job}>
          ${
            ref
              ? html`<a
                  href=${href(approvalPath(ref))}
                  aria-label=${`Approval request ${ref}`}
                >
                  <${Badge} tone="info" icon=${icon}>${ref}<//>
                </a>`
              : html`<${Icon} name=${icon} />`
          }
          <${TruncatedText} text=${title}>
            ${job ? html`<a href=${href(jobPath(job))}>${title}</a>` : html`<span>${title}</span>`}
          <//>
          <${Badge}
            tone=${reason ? 'danger' : 'ok'}
            icon=${reason ? 'alert' : 'check'}
          >
            ${reason ? 'Skipped' : verb}
          <//>
          ${reason && html`<span class="bulk-reason break-anywhere">${reason}</span>`}
        </li>`
    )}
  </ul>`;
}

/**
 * @param {{noun:string,verb:string,results:BulkResult[],dismiss:()=>void}} props - Latest bulk outcome
 * @returns {Markup} A live summary and the affected items, with refusals first
 */
export function BulkResults({ noun, verb, results, dismiss }) {
  const details = useRef(/** @type {HTMLDetailsElement | null} */ (null));
  useLayoutEffect(() => {
    if (details.current) {
      details.current.open = false;
    }
  }, [results]);

  const skipped = results.filter(({ reason }) => reason);
  const completed = results.filter(({ reason }) => !reason);
  const summary = [
    completed.length && `${plural(completed.length, noun)} ${verb}`,
    skipped.length &&
      `${completed.length ? skipped.length : plural(skipped.length, noun)} skipped`,
  ]
    .filter(Boolean)
    .join(', ');
  const announcement = [
    summary,
    ...skipped.map(({ ref, title, reason }) => `${ref ?? title}: ${reason}`),
  ].join('. ');
  const folded = completed.length > 3;

  return html`<div class="sr-only" role="status">${announcement}</div>
    ${
      results.length > 0 &&
      html`<${Card}
        class="bulk-results"
        title=${summary}
        actions=${html`<${IconButton} label="Dismiss results" icon="close" onClick=${dismiss} />`}
      >
        <${ResultRows}
          items=${folded ? skipped : [...skipped, ...completed]}
          verb=${verb}
        />
        ${
          folded &&
          html`<${Disclosure} label="Successful items" boxRef=${details}>
            <${ResultRows} items=${completed} verb=${verb} />
          <//>`
        }
      <//>`
    }`;
}

/**
 * @param {string} noun - Singular item name
 * @param {string} verb - Successful outcome
 * @param {()=>void} [focus] - Where to return after dismissal
 * @returns {{report:Markup,setResults:(items:BulkResult[])=>void}} Report that survives selection changes
 */
export function useBulkResults(noun, verb, focus = focusPageTitle) {
  const [results, setResults] = useState(/** @type {BulkResult[]} */ ([]));
  const report = html`<${BulkResults}
    noun=${noun}
    verb=${verb}
    results=${results}
    dismiss=${() => {
      setResults([]);
      focus();
    }}
  />`;
  return { report, setResults };
}
