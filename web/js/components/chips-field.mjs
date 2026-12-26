import { useContext, useState } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { usePrefixedId } from '../lib/use-prefixed-id.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { DraftFieldScope } from './draft-status.mjs';
import { Icon } from './icons.mjs';

/** @import { ContextType } from 'preact' */
/** @import { Markup } from '../types.d.ts' */

/**
 * @typedef {object} ChipDraft
 * @property {string | null} value - The chip the typed text adds, or null
 * when it cannot be added yet
 * @property {string} [note] - What the text reads as, or what is missing
 */

/**
 * The chips of a ChipsField, each with a remove button.
 *
 * @param
 * {{ label: string, values: string[], onChange: (values: string[]) => void, describedBy?: string, display?: (value: string) => Markup, name?: (value: string) => string }}
 * props - List label, values, change handler, the id of a hint that
 * describes the list, and how a value shows and is named, when not as it is
 * @returns {Markup} The list, or nothing when empty
 */
const Chips = ({ label, values, onChange, describedBy, display, name }) => {
  if (values.length === 0) {
    return null;
  }

  return html`<ul
    class="chips"
    aria-label=${label}
    aria-describedby=${describedBy}
  >
    ${values.map(
      value =>
        html`<li class="chip">
          ${display ? display(value) : value}
          <${IconButton}
            label=${`Remove ${name ? name(value) : value}`}
            onClick=${() => onChange(values.filter(item => item !== value))}
            icon="close"
          />
        </li>`
    )}
  </ul>`;
};

/**
 * Reads typed text as it is, trimmed.
 *
 * @param {string} draft - The input's text
 * @returns {ChipDraft} The chip it adds
 */
const asTyped = draft => ({ value: draft.trim() || null });

/** @param {ContextType<typeof DraftFieldScope>} entry - Pending form entry
 * @param {string} local - Input outside a draft
 * @param {(text:string)=>void} setLocal - Update local input
 * @returns {{ draft: string; setDraft: (text: string) => void; unfinished: string | false | undefined }} The draft, set draft and unfinished.
 */
function chipInput(entry, local, setLocal) {
  const draft = entry ? (entry.form.pending[entry.path]?.text ?? '') : local;
  /**
   * @param {string} text - Unfinished chip
   * @returns {void} No return value.
   */
  const setDraft = text =>
    entry
      ? entry.form.setPending(entry.path, text, entry.secret)
      : setLocal(text);
  const unfinished = entry?.form.warn && draft.trim();
  return { draft, setDraft, unfinished };
}

/**
 * The input and Add button of a ChipsField. `parse` reads the typed text:
 * Add stays off until it gives a value, and its note shows under the input.
 *
 * @param
 * {{ id: string, values: string[], onChange: (values: string[]) => void, placeholder?: string, hintId?: string, parse?: (draft: string) => ChipDraft, draftState?:[string,(value:string)=>void], compact?:boolean, suggestions?:string[], draftEntry?: ContextType<typeof DraftFieldScope> }}
 * props - The input's id, the values, change handler, placeholder, the id of
 * the field's hint, and how typed text reads
 * @returns {Markup} The row, and the note on the typed text
 */
const ChipsInput = ({
  id,
  values,
  onChange,
  placeholder,
  hintId,
  parse = asTyped,
  draftState,
  compact,
  suggestions,
  draftEntry,
}) => {
  const scope = useContext(DraftFieldScope);
  const entry = draftEntry ?? scope;
  const localState = useState('');
  const [local, setLocal] = draftState ?? localState;
  const { draft, setDraft, unfinished } = chipInput(entry, local, setLocal);
  const parsed = parse(draft);
  const noteId = parsed.note || unfinished ? `${id}-note` : undefined;
  /** Adds the draft as a chip unless it cannot be added or is listed. */
  const add = () => {
    const { value } = parsed;
    if (value && !values.includes(value)) {
      onChange([...values, value]);
    }

    if (value || !draft.trim()) {
      setDraft('');
    }
  };
  /** @param {KeyboardEvent} event - Enter adds the draft */
  const onKeyDown = event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      add();
    }
  };

  return html`<div class=${compact ? 'chips-entry' : 'row control-row'}>
      <input
        list=${suggestions ? `${id}-options` : undefined}
        id=${id}
        ref=${!entry && !draftState ? (/** @type {HTMLInputElement|null} */ input) => input?.setCustomValidity(draft.trim() ? 'Add or clear the unfinished entry before saving.' : '') : undefined}
        value=${draft}
        placeholder=${placeholder}
        aria-describedby=${[noteId, hintId].filter(Boolean).join(' ') || undefined}
        onInput=${(/** @type {Event} */ event) => setDraft(/** @type {HTMLInputElement} */ (event.currentTarget).value)}
        onKeyDown=${onKeyDown}
      />
      <button
        type="button"
        class="small"
        onClick=${add}
        disabled=${!parsed.value}
      >
        <${Icon} name="plus" />Add
      </button>
    </div>
    ${suggestions ? html`<datalist id=${`${id}-options`}>${suggestions.filter(v => !values.includes(v)).map(v => html`<option value=${v}></option>`)}</datalist>` : null}
    ${noteId ? html`<span class="hint" id=${noteId}>${unfinished ? 'You have an unfinished entry.' : parsed.note}</span>` : null}`;
};

/**
 * Editable list of short strings (labels, identities). With `canAdd` false
 * its values can only be removed: the list and the hint stay, the input goes.
 * `display`, `name` and `parse` show, name and read values that are not
 * plain text, such as phone numbers stored as digits.
 *
 * @param
 * {{ label: string, values: string[], onChange: (values: string[]) => void, placeholder?: string, hint?: string, canAdd?: boolean, icon?: Markup, display?: (value: string) => Markup, name?: (value: string) => string, parse?: (draft: string) => ChipDraft, draftState?:[string,(value:string)=>void], compact?:boolean, suggestions?:string[], draftEntry?: ContextType<typeof DraftFieldScope> }}
 * props - Label, values, change handler, placeholder, hint, whether values
 * can be added (true by default), an icon before the label, how a value
 * shows and is named, and how typed text reads
 * @returns {Markup} The field
 */
export const ChipsField = ({
  label,
  values,
  onChange,
  placeholder,
  hint,
  canAdd = true,
  icon,
  display,
  name,
  parse,
  draftState,
  compact,
  suggestions,
  draftEntry,
}) => {
  const id = usePrefixedId('chips');
  const hintId = hint ? `${id}-hint` : undefined;
  const text = icon
    ? html`<span class="with-icon">${icon}${label}</span>`
    : label;

  const controls = html`
    <${Chips}
      label=${label}
      values=${values}
      onChange=${onChange}
      describedBy=${canAdd ? undefined : hintId}
      display=${display}
      name=${name}
    />
    ${
      canAdd
        ? html`<${ChipsInput}
            id=${id}
            values=${values}
            onChange=${onChange}
            placeholder=${placeholder}
            hintId=${hintId}
            parse=${parse}
            draftState=${draftState}
            compact=${compact}
            suggestions=${suggestions}
            draftEntry=${draftEntry}
          />`
        : null
    }
  `;
  return html`<div class="field">
    ${canAdd ? html`<label for=${id}>${text}</label>` : html`<span class="label">${text}</span>`}
    ${compact ? html`<div class="compact-chips">${controls}</div>` : controls}
    ${hint ? html`<span class="hint" id=${hintId}>${hint}</span>` : null}
  </div>`;
};
