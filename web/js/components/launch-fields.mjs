import {
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'preact/hooks';

import { sameValue } from '../lib/draft-store.mjs';
import { html } from '../lib/html.mjs';
import {
  assignments,
  environmentEdit,
  environmentRows,
} from '../lib/launch-fields.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { DraftFieldScope } from './draft-status.mjs';
import { valueOf } from './fields/field.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @typedef {{text:string, set:(text:string)=>void}} Pending */
/** @typedef {{label:Markup, hint?:Markup, pending?:Pending}} Options */
/** @import { Pair } from '../lib/launch-fields.mjs' */
/** @import { RefObject } from 'preact' */

/** Keep unfinished entries in the same private draft as the list.
 * @param {Pending} [external] - Pending input for a JSON declaration
 * @returns {Pending} The editing buffer
 */
function usePending(external) {
  const scope = useContext(DraftFieldScope);
  const [text, set] = useState('');
  return (
    external ??
    (scope
      ? {
          text: scope.form.pending[scope.path]?.text ?? '',
          /** @param {string} next - Unfinished input */
          set: next => {
            scope.form.setPending(scope.path, next, true);
          },
        }
      : { text, set })
  );
}

/** Focus the next row after removal, or the blank row after adding.
 * @returns {{root:RefObject<HTMLDivElement|null>, focus:(index:number)=>void}} Row container and focus request
 */
function useRowFocus() {
  const root = useRef(/** @type {HTMLDivElement|null} */ (null));
  const target = useRef(-1);
  useLayoutEffect(() => {
    if (target.current >= 0) {
      const rows = root.current?.querySelectorAll('.launch-row');
      const row = rows?.[target.current] ?? rows?.item(rows.length - 1);
      /** @type {HTMLElement|null|undefined} */ (
        row?.querySelector('input,textarea')
      )?.focus();
      target.current = -1;
    }
  });
  return {
    root,
    /** @param {number} index - Next row */
    focus: index => {
      target.current = index;
    },
  };
}

/** Keep Shift+Enter available for literal newlines.
 * @param {()=>void} advance - Add or move forward
 * @returns {(event:KeyboardEvent)=>void} Input key handler
 */
const enter = advance => event => {
  if (event.key === 'Enter' && !event.isComposing && !event.shiftKey) {
    event.preventDefault();
    advance();
  }
};

/** A single line until the value contains a line break.
 * @param {{label:string,value:string,edit:(next:string)=>void,advance:()=>void,placeholder?:string,required?:boolean}} props - Literal value
 * @returns {Markup} Compact value control
 */
const Literal = ({ label, value, edit, advance, placeholder, required }) => {
  const lines = value.split(/\r\n?|\n/).length;
  return html`<textarea
    class="mono"
    aria-label=${label}
    value=${value}
    placeholder=${placeholder}
    required=${required}
    autocomplete="off"
    spellcheck=${false}
    rows=${Math.min(5, lines)}
    wrap=${lines === 1 ? 'off' : 'soft'}
    onInput=${(/** @type {Event} */ event) => edit(valueOf(event))}
    onKeyDown=${enter(advance)}
  ></textarea>`;
};

/** @param {Options & {root:RefObject<HTMLDivElement|null>, children:Markup}} props - Row group
 * @returns {Markup} Visible label and instructions
 */
const Rows = ({ root, label, hint, children }) =>
  html`<div class="field" role="group" aria-label=${label} ref=${root}>
    <span class="label">${label}</span>
    <span class="hint">${hint}</span>
    ${children}
  </div>`;

/** Preserve argument boundaries, including repeated flags.
 * @param {Options & {value?:string[],onChange:(args:string[])=>void,trim?:boolean,required?:boolean}} props - Ordered arguments
 * @returns {Markup} One editable row per argument
 */
export const ArgumentsField = ({
  label,
  hint,
  value = [],
  onChange,
  trim,
  required,
  pending,
}) => {
  const { root, focus } = useRowFocus();
  const { text, set } = usePending(pending);
  const next = trim ? text.trim() : text;
  /** Append exactly one argument. */
  const add = () => {
    if (next) {
      focus(value.length + 1);
      onChange([...value, next]);
      set('');
    }
  };
  return html`<${Rows}
    root=${root}
    label=${label}
    hint=${html`${hint} One argument per row. Enter spaces without quotes, e.g. <code>Demo project</code>.`}
  >
    ${[...value, text].map((arg, index) => {
      const last = index === value.length;
      return html`<div class="launch-row">
        <span class="muted small" aria-hidden="true">${index + 1}</span>
        <${Literal}
          label=${last ? 'New argument' : `Argument ${index + 1}`}
          value=${arg}
          required=${!last && required}
          placeholder=${last ? 'Add argument' : undefined}
          edit=${last ? set : (/** @type {string} */ item) => onChange(value.with(index, item))}
          advance=${last ? add : () => root.current?.querySelectorAll('textarea')[index + 1]?.focus()}
        />
        ${
          last
            ? html`<${IconButton}
                icon="plus"
                label="Add argument"
                disabled=${!next}
                onClick=${add}
              />`
            : html`<${IconButton}
                icon="trash"
                label=${`Remove argument ${index + 1}`}
                onClick=${() => {
                  focus(index);
                  onChange(value.toSpliced(index, 1));
                }}
              />`
        }
      </div>`;
    })}
  <//>`;
};

/** Only pending names and new entries live outside the authoritative map.
 * @param {Options & {value?:Record<string,string>,onChange:(env:Record<string,string>)=>void,references?:boolean}} props - Environment
 * @returns {Markup} Editable name and value columns
 */
export const EnvironmentField = ({
  label,
  hint,
  value = {},
  onChange,
  references = false,
  pending,
}) => {
  const { root, focus } = useRowFocus();
  const id = useId();
  const { text, set } = usePending(pending);
  const { saved, rows, errors, blank, entry } = environmentRows(
    value,
    text,
    references
  );
  const last = rows.length - 1;
  /** Commit complete rows only when no name would overwrite another.
   * @param {Pair[]} items - Existing rows and pasted additions
   * @param {Pair} draft - Unfinished add row
   * @param {Pair[]} [base] - Saved keys after a removal
   */
  const update = (items, draft, base = saved) => {
    const edit = environmentEdit(items, draft, base, references);
    set(edit.pending);
    if (!sameValue(edit.next, value)) {
      onChange(edit.next);
    }
  };
  const items = rows.slice(0, last);
  const canAdd = !blank && !errors.some(Boolean);
  /** Add the entry and leave another blank row ready. */
  const add = () => {
    if (canAdd) {
      focus(last + 1);
      update(rows, ['', '']);
    }
  };
  const paste = pasteInto(blank, items, focus, update);
  return html`<${Rows}
    root=${root}
    label=${label}
    hint=${html`${hint} Paste <code>KEY=value</code> lines into the new name field. ${references ? 'Use secret:id references for values.' : 'Shift+Enter adds a line to a value.'}`}
  >
    ${rows.map(([name, item], i) => {
      const fresh = i === last;
      const error = errors[i];
      /** @param {Pair} pair - Edited row */
      const edit = pair => {
        if (fresh) {
          update(items, pair);
        } else {
          update(items.with(i, pair), entry);
        }
      };
      /** Drop a saved or pasted row without disturbing unfinished edits. */
      const remove = () => {
        focus(i);
        update(items.toSpliced(i, 1), entry, saved.toSpliced(i, 1));
      };
      return html`<${VariableRow}
        ...${{ name, item, id, i, error, fresh, paste, edit, remove, canAdd, add, root }}
      />`;
    })}
  <//>`;
};

/** @param {{name:string,item:string,id:string,i:number,error?:string,fresh:boolean,paste:(event:ClipboardEvent)=>void,edit:(pair:Pair)=>void,remove:()=>void,canAdd:boolean,add:()=>void,root:RefObject<HTMLDivElement|null>}} props - Variable row controls
 * @returns {Markup} Name, value, action and validation feedback
 */
function VariableRow({
  name,
  item,
  id,
  i,
  error,
  fresh,
  paste,
  edit,
  remove,
  canAdd,
  add,
  root,
}) {
  return html`<div class="launch-row environment-row">
    <input
      class="mono"
      aria-label=${fresh ? 'New variable name' : `Variable name ${i + 1}`}
      placeholder="Name"
      value=${name}
      spellcheck=${false}
      autocomplete="off"
      autocapitalize="off"
      aria-invalid=${error ? 'true' : undefined}
      aria-describedby=${error ? `${id}-${i}` : undefined}
      onPaste=${fresh ? paste : undefined}
      onInput=${(/** @type {Event} */ e) => edit([valueOf(e), item])}
      onKeyDown=${enter(() => root.current?.querySelectorAll('textarea')[i]?.focus())}
    />
    <${Literal}
      label=${fresh ? 'New variable value' : `Value ${i + 1}`}
      placeholder="Value"
      value=${item}
      edit=${(/** @type {string} */ next) => edit([name, next])}
      advance=${fresh ? add : () => root.current?.querySelectorAll('input')[i + 1]?.focus()}
    />
    ${
      fresh
        ? html`<${IconButton}
            label="Add variable"
            icon="plus"
            disabled=${!canAdd}
            onClick=${add}
          />`
        : html`<${IconButton}
            label=${`Remove ${name || `variable ${i + 1}`}`}
            tooltip=${name.length > 32 ? `Remove ${name.slice(0, 29)}…` : undefined}
            icon="trash"
            onClick=${remove}
          />`
    }
    ${error && html`<span class="error" id=${`${id}-${i}`}>${error}</span>`}
  </div>`;
}

/** @param {boolean} blank - Whether the new row is empty
 * @param {Pair[]} items - Existing rows
 * @param {(index:number)=>void} focus - Next row
 * @param {(rows:Pair[],entry:Pair)=>void} update - Apply the paste once
 * @returns {(event:ClipboardEvent)=>void} Paste handler
 */
const pasteInto = (blank, items, focus, update) => event => {
  const data = event.clipboardData?.getData('text/plain');
  if (!data || !blank || !data.includes('=')) {
    return;
  }
  event.preventDefault();
  const next = [...items, ...assignments(data)];
  focus(next.length);
  update(next, ['', '']);
};
