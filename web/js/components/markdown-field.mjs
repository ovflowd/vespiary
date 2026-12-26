import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import {
  editorHistory,
  formatEdit,
  listEdit,
  snapshot,
  unwrap,
} from '../lib/editor.mjs';
import { html } from '../lib/html.mjs';
import { useDebounced } from '../lib/use-poll.mjs';
import { usePrefixedId } from '../lib/use-prefixed-id.mjs';
import { Field } from './fields/field.mjs';
import { EditorFooter, PlainEditor } from './markdown-editor-parts.mjs';
import { MarkdownToolbar, command } from './markdown-toolbar.mjs';
import { Markdown } from './markdown.mjs';
import { Tabs } from './tabs.mjs';

/** @import { VNode, RefObject } from 'preact' */
/** @import { Snapshot } from '../lib/editor.mjs' */
/** @import { Dispatch, StateUpdater } from 'preact/hooks' */
/** @import { Markup } from '../types.d.ts' */
/** @import { MarkdownProps } from './markdown/types.d.ts' */
/** @import { TextFieldProps } from './fields/types.d.ts' */

export { MarkdownHelpLink } from './markdown-editor-parts.mjs';

/**
 * @typedef {Pick<TextFieldProps, 'label'|'value'|'onInput'|'hint'|'error'|'required'|'rows'|'placeholder'|'spellcheck'> &
 * Pick<MarkdownProps, 'onTaskToggle'|'softBreaks'> & {
 * plain?:boolean, limit?:number, compact?:boolean,
 * inputRef?:{current:HTMLTextAreaElement|null},
 * textarea?: Record<string,unknown>
 * }} MarkdownFieldProps
 */

/**
 * Mount with the current draft and suspend task edits during the debounce.
 * @param {MarkdownFieldProps} props - Draft and display options
 * @returns {VNode} Markup for the markdown.
 */
const Preview = ({ value, onTaskToggle, softBreaks, compact }) => {
  const source = useDebounced(value, 150);
  return value.trim()
    ? html`<${Markdown}
        source=${source}
        softBreaks=${softBreaks}
        variant=${compact ? 'compact' : 'full'}
        openRouteLinksInNewTab
        onTaskToggle=${value === source ? onTaskToggle : undefined}
      />`
    : html`<span class="muted">Nothing to preview</span>`;
};

/** @param {MarkdownFieldProps} props - Controlled draft
 * @param {{current:HTMLTextAreaElement|null}} inputRef - Persistent textarea
 * @returns {{ history: { readonly undo: boolean; readonly redo: boolean; record(before: Snapshot, after: Snapshot, typing?: boolean, now?: number): void; move(current: Snapshot, redo: boolean): Snapshot | undefined }; current: RefObject<string>; before: RefObject<{ value: string; selectionStart: number; selectionEnd: number } | null> }} The history, current and before.
 */
const useHistoryState = (props, inputRef) => {
  const current = useRef(props.value);
  const before = useRef(/** @type {ReturnType<typeof snapshot>|null} */ (null));
  const [history, setHistory] = useState(editorHistory);
  useLayoutEffect(() => {
    if (current.current !== props.value) {
      const box = inputRef.current;
      if (box?.closest('[hidden]') && props.onTaskToggle) {
        history.record(
          { ...snapshot(box), value: current.current },
          snapshot(box)
        );
        box.dispatchEvent(new CustomEvent('draftchange', { bubbles: true }));
      } else {
        setHistory(editorHistory());
      }
      current.current = props.value;
    }
  }, [props.value]);
  useLayoutEffect(() => {
    const form = inputRef.current?.form;
    /**
     * Clear undo on saves that leave the form mounted.
     * @returns {void} No return value.
     */
    const reset = () => setHistory(editorHistory());
    form?.addEventListener('draftsaved', reset);
    return () => form?.removeEventListener('draftsaved', reset);
  }, [inputRef]);
  return { history, current, before };
};

/** @param {MarkdownFieldProps} props - Controlled draft
 * @param {{current:HTMLTextAreaElement|null}} inputRef - Persistent textarea
 * @returns {{ history: { readonly undo: boolean; readonly redo: boolean; record(before: Snapshot, after: Snapshot, typing?: boolean, now?: number): void; move(current: Snapshot, redo: boolean): Snapshot | undefined }; move: (redo: boolean) => void; writeEdit: (next: ReturnType<typeof snapshot> | undefined, moving?: boolean) => void; capture: (event: InputEvent) => void; input: (event: InputEvent) => void }} The history, move, write edit and capture.
 */
const useHistory = (props, inputRef) => {
  const { history, current, before } = useHistoryState(props, inputRef);
  /** @param {ReturnType<typeof snapshot>|undefined} next - Replacement
   * @param {boolean} [moving] - Restoring history */
  const writeEdit = (next, moving = false) => {
    const box = inputRef.current;
    if (!box || !next) {
      return;
    }
    if (!moving) {
      history.record(snapshot(box), next);
    }
    current.current = next.value;
    box.value = next.value;
    box.dispatchEvent(new CustomEvent('draftchange', { bubbles: true }));
    box.focus();
    box.setSelectionRange(next.selectionStart, next.selectionEnd);
    props.onInput(next.value);
  };
  /** @param {boolean} redo - History direction */
  const move = redo => {
    const box = inputRef.current;
    if (box) {
      writeEdit(history.move(snapshot(box), redo), true);
    }
  };
  /** @param {InputEvent} event - Native edit */
  const capture = event => {
    const box = /** @type {HTMLTextAreaElement} */ (event.currentTarget);
    if (
      event.inputType === 'historyUndo' ||
      event.inputType === 'historyRedo'
    ) {
      event.preventDefault();
      move(event.inputType === 'historyRedo');
    } else {
      before.current = snapshot(box);
    }
  };
  /** @param {InputEvent} event - Native edit */
  const input = event => {
    const box = /** @type {HTMLTextAreaElement} */ (event.currentTarget);
    const after = snapshot(box);
    const pos = Math.max(0, after.selectionEnd - (event.data?.length ?? 0));
    history.record(
      before.current ?? {
        value: current.current,
        selectionStart: pos,
        selectionEnd: pos,
      },
      after,
      event.inputType === 'insertText'
    );
    before.current = null;
    current.current = after.value;
    props.onInput(after.value);
  };
  return { history, move, writeEdit, capture, input };
};

/**
 * @param {MarkdownFieldProps} props - Controlled draft and preferred height
 * @returns {{ inputRef: { current: HTMLTextAreaElement | null }; write: string; preview: string; writing: boolean; active: string; setActive: Dispatch<StateUpdater<string>> }} The input ref, write, preview and writing.
 */
const useTabs = props => {
  const local = useRef(/** @type {HTMLTextAreaElement|null} */ (null));
  const { inputRef = local, value, rows = 4 } = props;
  const id = usePrefixedId('editor');
  const write = `${id}-write`;
  const preview = `${id}-preview`;
  const [active, setActive] = useState(write);
  const writing = active === write;
  useLayoutEffect(() => {
    const box = inputRef.current;
    if (writing && box && !CSS.supports('field-sizing', 'content')) {
      box.rows = 1;
      const line = Number.parseFloat(getComputedStyle(box).lineHeight);
      if (line) {
        box.rows = Math.max(rows, Math.ceil(box.scrollHeight / line));
      }
    }
  }, [value, writing, rows, inputRef]);

  return { inputRef, write, preview, writing, active, setActive };
};

/**
 * @param {MarkdownFieldProps} props - Draft
 * @returns {{ menu: string; setMenu: Dispatch<StateUpdater<string>>; choose: (name: string) => void; apply: (action: string, arg?: string) => void; close: () => void; history: { readonly undo: boolean; readonly redo: boolean; record(before: Snapshot, after: Snapshot, typing?: boolean, now?: number): void; move(current: Snapshot, redo: boolean): Snapshot | undefined }; move: (redo: boolean) => void; writeEdit: (next: ReturnType<typeof snapshot> | undefined, moving?: boolean) => void; capture: (event: InputEvent) => void; input: (event: InputEvent) => void; inputRef: { current: HTMLTextAreaElement | null }; write: string; preview: string; writing: boolean; active: string; setActive: Dispatch<StateUpdater<string>> }} The tabs, edits, menu and set menu.
 */
const useCommands = props => {
  const tabs = useTabs(props);
  const { inputRef, writing, setActive, preview, write } = tabs;
  const edits = useHistory(props, inputRef);
  const [menu, setMenu] = useState('');
  /** Restore the cursor after leaving a picker. */
  const close = () => {
    setMenu('');
    inputRef.current?.focus();
  };
  /** @param {string} action - Formatting choice
   * @param {string} [arg] - Optional argument */
  const apply = (action, arg) => {
    const box = inputRef.current;
    close();
    if (box) {
      edits.writeEdit(formatEdit(box, action, arg));
    }
  };
  /** @param {string} name - Toolbar command */
  const choose = name => {
    if (name === 'Preview') {
      setActive(writing ? preview : write);
      setMenu('');
      queueMicrotask(() =>
        writing
          ? document.getElementById(`tab-${preview}`)?.focus()
          : inputRef.current?.focus()
      );
    } else if (name === 'Undo' || name === 'Redo') {
      close();
      edits.move(name === 'Redo');
    } else if (
      [
        'More formatting',
        'Heading',
        'Table',
        'Link',
        'Image',
        'Code block',
      ].includes(name)
    ) {
      const box = inputRef.current;
      const plain =
        box &&
        ['Link', 'Image', 'Code block'].includes(name) &&
        unwrap(box, name);
      if (plain) {
        setMenu('');
        edits.writeEdit(plain);
      } else {
        setMenu(menu === name ? '' : name);
      }
    } else {
      apply(name);
    }
  };
  return { ...tabs, ...edits, menu, setMenu, choose, apply, close };
};

/**
 * @param {MarkdownFieldProps} props - Draft
 * @returns {{ shortcut: (event: KeyboardEvent) => void; paste: (event: ClipboardEvent) => void; menu: string; setMenu: Dispatch<StateUpdater<string>>; choose: (name: string) => void; apply: (action: string, arg?: string) => void; close: () => void; history: { readonly undo: boolean; readonly redo: boolean; record(before: Snapshot, after: Snapshot, typing?: boolean, now?: number): void; move(current: Snapshot, redo: boolean): Snapshot | undefined }; move: (redo: boolean) => void; writeEdit: (next: ReturnType<typeof snapshot> | undefined, moving?: boolean) => void; capture: (event: InputEvent) => void; input: (event: InputEvent) => void; inputRef: { current: HTMLTextAreaElement | null }; write: string; preview: string; writing: boolean; active: string; setActive: Dispatch<StateUpdater<string>> }} The edits, shortcut and paste.
 */
const useEditor = props => {
  const edits = useCommands(props);
  const { menu, close, inputRef, choose, apply } = edits;
  /** @param {KeyboardEvent} event - Editor shortcuts */
  const shortcut = event => {
    if (event.defaultPrevented || event.isComposing || event.altKey) {
      return;
    }
    if (menu && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    const box = inputRef.current;
    if (event.metaKey || event.ctrlKey) {
      const action = command(event);
      if (action && (action === 'Preview' || event.target === box)) {
        event.preventDefault();
        choose(action);
      }
    } else if (
      box &&
      event.target === box &&
      ['Enter', 'Tab'].includes(event.key)
    ) {
      const next = listEdit(box, event.key, event.shiftKey);
      if (next) {
        event.preventDefault();
        edits.writeEdit(next);
      }
    }
  };
  /** @param {ClipboardEvent} event - Link paste */
  const paste = event => {
    const box = inputRef.current;
    const url = event.clipboardData?.getData('text/plain').trim();
    if (
      !event.defaultPrevented &&
      event.target === box &&
      box &&
      box.selectionStart !== box.selectionEnd &&
      url &&
      /^https?:\/\/\S+$/i.test(url)
    ) {
      event.preventDefault();
      apply('Link', url);
    }
  };
  return { ...edits, shortcut, paste };
};
/**
 * @param {{props:MarkdownFieldProps & {wiring:Record<string,any>},editor:ReturnType<typeof useEditor>}} state - Persistent writing surface
 * @returns {VNode} Markup for the write panel.
 */
const WritePanel = ({ props, editor }) => {
  const { inputRef, write, writing, setActive } = editor;
  const { value, rows = 4, wiring } = props;
  return html`
    <div
      role="tabpanel"
      hidden=${!writing}
      id=${`panel-${write}`}
      aria-labelledby=${`tab-${write}`}
    >
      <textarea
        ...${wiring}
        ref=${inputRef}
        onInvalid=${() => {
          if (!writing) {
            setActive(write);
            queueMicrotask(() => inputRef.current?.focus());
          }
        }}
        rows=${rows}
        value=${value}
        placeholder=${props.placeholder}
        spellcheck=${props.spellcheck ?? true}
        onBeforeInput=${editor.capture}
        onInput=${editor.input}
        onPointerDown=${() => editor.setMenu('')}
        ...${props.textarea}
      ></textarea>
    </div>
  `;
};
/**
 * @param {MarkdownFieldProps & {wiring:Record<string,any>}} props - Control and accessible label wiring
 * @returns {VNode} Markup for “Markdown editor”, or no content when hidden.
 */
const Editor = props => {
  const editor = useEditor(props);
  const { write, preview, writing, active, setActive, shortcut } = editor;
  const { value, limit } = props;
  return html`<div
    class="md-editor"
    data-document=""
    onKeyDown=${shortcut}
    onPaste=${editor.paste}
    onFocusOut=${(/** @type {FocusEvent} */ event) => {
      if (
        !(
          /** @type {HTMLElement} */ (event.currentTarget).contains(
            /** @type {Node|null} */ (event.relatedTarget)
          )
        )
      ) {
        editor.setMenu('');
      }
    }}
  >
    <div class="md-editor-head">
      <${Tabs}
        tabs=${[
          { id: write, label: 'Write' },
          { id: preview, label: 'Preview' },
        ]}
        value=${active}
        onChange=${(/** @type {string} */ tab) => {
          editor.setMenu('');
          setActive(tab);
        }}
        label="Markdown editor"
      />
    </div>
    ${writing && html`<${MarkdownToolbar} editor=${editor} />`}
    <${WritePanel} props=${props} editor=${editor} />
    <div
      class="md-preview"
      role="tabpanel"
      hidden=${writing}
      tabindex="0"
      id=${`panel-${preview}`}
      aria-labelledby=${`tab-${preview}`}
    >
      ${!writing && html`<${Preview} ...${props} />`}
    </div>
    <${EditorFooter} value=${value} limit=${limit} />
  </div>`;
};

/**
 * Keep the controlled textarea mounted so switching tabs preserves selections.
 * @param {MarkdownFieldProps} props - Draft, label and validation
 * @returns {VNode} Markup for the field.
 */
export const MarkdownField = props =>
  html`<${Field}
    label=${props.label}
    hint=${props.hint}
    error=${props.error}
    required=${props.required}
  >
    ${(/** @type {Record<string,any>} */ wiring) => html`<${props.plain ? PlainEditor : Editor} ...${props} wiring=${wiring} />`}
  <//>`;
