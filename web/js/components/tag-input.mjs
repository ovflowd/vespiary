import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { usePrefixedId } from '../lib/use-prefixed-id.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { Field } from './fields/field.mjs';
import { wrapIndex } from './selection-index.mjs';
import { Tooltip } from './tooltip.mjs';

/** @import { Dispatch, StateUpdater } from 'preact/hooks' */
/** @import { RefObject } from 'preact' */
/** @import { Markup } from '../types.d.ts' */
/** @typedef {{scope:string,projectId?:string,tagCounts?:{tag:string,count:number}[]}} TagGroup */
/** @typedef {{values:string[],onChange:(tags:string[])=>void,suggestions?:string[],groups?:TagGroup[],scope?:string,project?:string,filter?:boolean,draftState?:[string,(text:string)=>void]}} TagProps */

/** @param {string[]} tags - Current chips
 * @param {string} tag - Trimmed candidate
 * @returns {"" | "Enter a tag without control characters." | "Use at most 48 characters per tag." | "Tag already added." | "Use at most 20 tags."} A validation message for the candidate tag, or an empty string when accepted.
 */
export const tagError = (tags, tag) => {
  if (!tag || /[\p{Cc}]/u.test(tag)) {
    return 'Enter a tag without control characters.';
  }
  if (tag.length > 48) {
    return 'Use at most 48 characters per tag.';
  }
  if (tags.includes(tag)) {
    return 'Tag already added.';
  }
  return tags.length >= 20 ? 'Use at most 20 tags.' : '';
};

/** Sum authorized facets across statuses for the selected destination.
 * @param {TagProps} props - Scope and available facets
 * @returns {Map<string, number>} Sum authorized facets across statuses for the selected destination.
 */
const tagCounts = ({ groups = [], suggestions = [], scope, project }) => {
  const counts = new Map();
  if (!groups.some(group => group.tagCounts)) {
    for (const tag of suggestions) {
      counts.set(tag, 0);
    }
  }
  for (const group of groups) {
    if (scope && scope !== 'all' && group.scope !== scope) {
      continue;
    }
    if (scope === 'project' && project && project !== group.projectId) {
      continue;
    }
    for (const { tag, count } of group.tagCounts ?? []) {
      counts.set(tag, (counts.get(tag) ?? 0) + count);
    }
  }
  return counts;
};
/** @param {TagProps} props - Scope and available facets
 * @param {string} query - Trimmed draft
 * @returns {{ tag: string, count: number | null }[]} Matching unused tags, plus a new tag with no count when valid.
 */
const choices = (props, query) => {
  const counts = tagCounts(props);
  const { values } = props;
  /** @type {{tag: string, count: number | null}[]} */
  const options = [...counts]
    .filter(
      ([tag]) =>
        !values.includes(tag) && tag.toLowerCase().includes(query.toLowerCase())
    )
    .toSorted(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .map(([tag, count]) => ({ tag, count }));
  if (!query.includes(',') && !counts.has(query) && !tagError(values, query)) {
    options.push({ tag: query, count: null });
  }
  return options;
};

/** @param {string[]} values - Current chips
 * @param {string[]} items - Pending additions
 * @returns {{ next: string[]; message: string; rejected: string }} The next and message.
 */
export const mergeTags = (values, items) => {
  const next = [...values];
  const rejected = [];
  let message = '';
  for (const item of items) {
    const tag = item.trim();
    const invalid = tagError(next, tag);
    if (invalid) {
      rejected.push(item);
      message = invalid;
    } else {
      next.push(tag);
    }
  }
  return { next, message, rejected: rejected.join(',') };
};
/** Paste bypasses native input even when every candidate is rejected.
 * @param {HTMLInputElement|null} input - Tag editor
 * @returns {boolean | undefined} Whether the check passes for tag editor.
 */
const changed = input =>
  input?.dispatchEvent(new CustomEvent('draftchange', { bubbles: true }));

/**
 * @param {TagProps} props - Committed tags and optional form draft
 * @returns {{ candidates: any[]; values: string[]; draft: string; setDraft: (text: string) => void; query: string; error: string; setError: Dispatch<StateUpdater<string>>; open: boolean; setOpen: Dispatch<StateUpdater<boolean>>; index: number; setIndex: Dispatch<StateUpdater<number>>; options: { tag: any; count: any }[]; visible: boolean; active: { tag: any; count: any } | undefined; id: string; input: RefObject<HTMLInputElement | null>; commit: (items: string[]) => void; update: (next: string[]) => void }} The values, draft, set draft and query.
 */
const useTags = props => {
  const { values, onChange } = props;
  const local = useState('');
  const [draft, setDraft] = props.draftState ?? local;
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(-1);
  const id = usePrefixedId('tags');
  const input = useRef(/** @type {HTMLInputElement|null} */ (null));
  const query = draft.trim();
  const options = choices(props, query);
  const visible = open && options.length > 0;
  const active = visible ? options[index] : undefined;
  useLayoutEffect(() => {
    if (active) {
      document.getElementById(id + index)?.scrollIntoView({ block: 'nearest' });
    }
  }, [index, id, visible]);
  /** @param {string[]} next - New set of chips */
  const update = next => {
    changed(input.current);
    onChange(next);
    setError('');
    setIndex(-1);
    input.current?.focus();
  };
  /** @param {string[]} items - One choice or pasted tags */
  const commit = items => {
    const { next, message, rejected } = mergeTags(values, items);
    if (next.length !== values.length) {
      update(next);
    } else if (rejected !== draft) {
      changed(input.current);
    }
    setDraft(rejected);
    setError(message);
    setOpen(false);
    setIndex(-1);
  };
  return {
    candidates: active ? [active.tag] : draft.split(','),
    values,
    draft,
    setDraft,
    query,
    error,
    setError,
    open,
    setOpen,
    index,
    setIndex,
    options,
    visible,
    active,
    id,
    input,
    commit,
    update,
  };
};
/**
 * @param {ReturnType<typeof useTags>} state - Input and options
 * @returns {{ keydown: (event: KeyboardEvent) => void; paste: (event: ClipboardEvent) => void }} The keydown and paste.
 */
const handlers = state => {
  const {
    open,
    setOpen,
    index,
    setIndex,
    options,
    active,
    values,
    draft,
    input,
    commit,
    update,
  } = state;
  const canCommitOnTab = active || (draft && !state.error);
  /** @param {KeyboardEvent} event - Combobox key */
  const keydown = event => {
    if (event.isComposing) {
      return;
    }
    const key = event.key;
    if (key === 'Escape' && open) {
      setOpen(false);
      setIndex(-1);
      event.stopPropagation();
    } else if (['ArrowDown', 'ArrowUp'].includes(key) && options.length) {
      setOpen(true);
      const last = options.length - 1;
      const previous = index <= 0 ? last : index - 1;
      setIndex(
        key === 'ArrowDown' ? wrapIndex(index, 1, options.length) : previous
      );
    } else if (key === 'Backspace' && !draft && values.length) {
      update(values.slice(0, -1));
    } else if (
      ['Enter', ','].includes(key) ||
      (key === 'Tab' && canCommitOnTab)
    ) {
      commit(state.candidates);
    } else {
      return;
    }
    event.preventDefault();
  };
  /** @param {ClipboardEvent} event - Multiple tags */
  const paste = event => {
    const text = event.clipboardData?.getData('text/plain');
    if (text?.includes(',')) {
      event.preventDefault();
      const node = input.current;
      commit(
        (
          draft.slice(0, node?.selectionStart ?? 0) +
          text +
          draft.slice(node?.selectionEnd ?? 0)
        ).split(',')
      );
    }
  };
  return { keydown, paste };
};
/**
 * @param {ReturnType<typeof useTags>} state - Filtered choices
 * @returns {Markup} Markup for “Tag suggestions”, or no content when hidden.
 */
const suggestionsList = ({ id, visible, index, options, commit }) => html`
  <ul id=${id} role="listbox" aria-label="Tag suggestions" hidden=${!visible}>
    ${visible && options.map(({ tag, count }, i) => html`<li role="option" id=${id + i} aria-selected=${i === index} onMouseDown=${(/** @type {MouseEvent} */ e) => e.preventDefault()} onClick=${() => commit([tag])}>${count === null ? `Create '${tag}'` : html`${tag}<span class="muted">${count}</span>`}</li>`)}
  </ul>
`;
/**
 * @param {TagProps} props - Committed tags and optional form draft
 * @returns {Markup} Markup for “Tags”.
 */
export const TagInput = props => {
  const state = useTags(props);
  const { values, draft, query, error, update } = state;
  const { keydown, paste } = handlers(state);
  const counter = `${values.length}/20 tags · ${draft.length}/48 characters`;
  return html`<${Field}
    label="Tags"
    hint=${props.filter ? undefined : counter}
    error=${error || (query && tagError(values, query))}
  >
    ${(/** @type {Record<string,unknown>} */ wiring) =>
      html`<div class="tag-input">
        ${values.map(
          tag =>
            html`<span class="chip"
              >${tag}<${IconButton}
                label=${`Remove ${tag}`}
                onClick=${() => update(values.filter(value => value !== tag))}
                icon="close"
            /></span>`
        )}
        <${Tooltip}
          content=${props.filter ? counter : undefined}
          toggleOnClick=${false}
          ><input
            ...${wiring}
            ref=${state.input}
            role="combobox"
            autocomplete="off"
            aria-autocomplete="list"
            aria-controls=${state.id}
            aria-expanded=${state.visible}
            aria-activedescendant=${state.active ? state.id + state.index : undefined}
            value=${draft}
            placeholder="Type a tag"
            onInput=${(/** @type {Event} */ event) => {
              state.setDraft(
                /** @type {HTMLInputElement} */ (event.currentTarget).value
              );
              state.setError('');
              state.setIndex(-1);
              state.setOpen(true);
            }}
            onFocus=${() => state.setOpen(true)}
            onClick=${() => state.setOpen(true)}
            onBlur=${() => {
              state.setOpen(false);
              state.setIndex(-1);
            }}
            onKeyDown=${keydown}
            onPaste=${paste}
        /><//>
        ${suggestionsList(state)}
      </div>`}
  <//>`;
};
