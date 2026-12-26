import { useState } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { referenceLabel, useReferenceSearch } from '../lib/references.mjs';
import { TextField } from './fields/text-field.mjs';
import { ReferenceMark } from './reference-chip.mjs';

/** @import { searchReferences } from '../lib/references.mjs' */
/** @import {Reference} from '../lib/references.d.ts' */
/** @import {Markup} from '../types.d.ts' */

/**
 * Multi-select issues from readable projects when queuing a job.
 * @param {{project?:string,selected:Reference[],onPick:(items:Reference[])=>void,load?:typeof searchReferences}} props - Current selection
 * @returns {Markup} Search field and results
 */
export const IssuePicker = ({ project, selected, onPick, load }) => {
  const [text, setText] = useState('');
  const items = useReferenceSearch(
    text.trim() ? { q: text.trim(), project, kind: 'issue' } : null,
    load
  );
  const found = items.filter(
    item => !selected.some(link => link.url === item.url)
  );
  return html`<div class="issue-picker">
    <${TextField}
      label="Linked issues"
      value=${text}
      onInput=${setText}
      placeholder="Search by title or issue number"
    />
    ${
      selected.length
        ? html`<ul class="issue-links" aria-label="Selected issues">
            ${selected.map(
              item =>
                html`<li key=${item.url}>
                  <button
                    type="button"
                    class="secondary"
                    aria-label=${`Remove ${referenceLabel(item)}`}
                    onClick=${() => onPick(selected.filter(link => link.url !== item.url))}
                  >
                    ${referenceLabel(item)} ×
                  </button>
                </li>`
            )}
          </ul>`
        : null
    }
    ${
      found.length && selected.length < 20
        ? html`<ul class="reference-results" aria-label="Issue search results">
            ${found.map(
              item =>
                html`<li key=${item.url}>
                  <button
                    type="button"
                    class="secondary"
                    onClick=${() => {
                      onPick([...selected, item]);
                      setText('');
                    }}
                  >
                    <${ReferenceMark} item=${item} /> ${referenceLabel(item)} ·
                    ${item.title}
                  </button>
                </li>`
            )}
          </ul>`
        : null
    }
  </div>`;
};
