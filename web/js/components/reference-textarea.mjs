import { useRef } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { usePrefixedId } from '../lib/use-prefixed-id.mjs';
import {
  ReferenceSuggestions,
  useReferencePicker,
} from './chat/reference-suggestions.mjs';
import { Field } from './fields/field.mjs';

/** @import {Markup} from '../types.d.ts' */

/**
 * Use the shared chat reference picker in forms that own submission.
 * @param {{project?:string,label:string,hint?:string,text:string,onInput:(text:string)=>void}} props - Labeled field and draft
 * @returns {Markup} Reply or comment field
 */
export const ReferenceTextarea = ({ label, hint, text, onInput, project }) => {
  const box = useRef(/** @type {HTMLTextAreaElement|null} */ (null));
  const id = usePrefixedId('references');
  const picker = useReferencePicker(text, onInput, box, { project });
  const open = picker.items.length > 0;
  return html`<div class="reference-field">
    <${Field} label=${label} hint=${hint}>
      ${(/** @type {Record<string, any>} */ wiring) =>
        html`<textarea
          ...${wiring}
          ref=${box}
          rows="4"
          value=${text}
          aria-autocomplete="list"
          aria-controls=${open ? id : undefined}
          aria-activedescendant=${open ? `${id}-${picker.active}` : undefined}
          onSelect=${picker.onCaret}
          onKeyDown=${picker.onKey}
          onInput=${(/** @type {Event} */ event) => {
            onInput(
              /** @type {HTMLTextAreaElement} */ (event.currentTarget).value
            );
            picker.onCaret(event);
          }}
        ></textarea>`}
    <//>
    ${open ? html`<${ReferenceSuggestions} id=${id} picker=${picker} />` : null}
  </div>`;
};
