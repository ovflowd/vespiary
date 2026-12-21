import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { useDebounced } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { Field } from './fields.mjs';
import { Icon } from './icons.mjs';
import { Markdown } from './markdown.mjs';
import { Tabs } from './tabs.mjs';
import { Tooltip } from './tooltip.mjs';
import { usePrefixedId } from './ui.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { MarkdownProps } from './markdown/types.d.ts' */
/** @import { TextFieldProps } from './fields.mjs' */

const GUIDE =
  'https://docs.github.com/en/get-started/writing-on-github/getting-started-with-writing-and-formatting-on-github/basic-writing-and-formatting-syntax';
const HELP =
  "Opens GitHub's Markdown guide in a new tab; Vespiary supports GitHub Flavored Markdown and Mermaid diagrams. GitHub Flavored Markdown spec: https://github.github.com/gfm/";

/** Keep the draft open when following the formatting guide. */
export const MarkdownHelpLink = () =>
  html`<${Tooltip} content=${HELP} toggleOnClick=${false}>
    <a class="md-help" href=${GUIDE} target="_blank" rel="noopener noreferrer"
      >Markdown help <${Icon} name="external"
    /></a>
  <//>`;

const formats = [
  ['Bold', 'B', '**', 'b'],
  ['Italic', 'I', '_', 'i'],
  ['Code', '<>', '`'],
  ['Link', '↗', '[', 'k'],
  ['List', '•', '- '],
  ['Task list', '☑', '- [ ] '],
  ['Quote', '❝', '> '],
  ['Heading', 'H', '## '],
];

/**
 * Keep the inserted text selected so typing can replace a placeholder.
 * @param {HTMLTextAreaElement} box - Active editor
 * @param {string[]} format - Toolbar entry
 */
const applyFormat = (box, [label, , marker]) => {
  const { selectionStart: start, selectionEnd: end, value } = box;
  const selected = value.slice(start, end) || label;
  const lines = marker.endsWith(' ');
  const link = marker === '[';
  const prefix =
    lines && start && value[start - 1] !== '\n' ? `\n${marker}` : marker;
  const body = lines ? selected.replaceAll('\n', `\n${marker}`) : selected;
  const closing = link ? '](https://)' : marker;
  const suffix = lines ? '' : closing;
  box.focus();
  box.setRangeText(`${prefix}${body}${suffix}`, start, end);
  const position = start + prefix.length;
  if (link && start !== end) {
    const url = position + body.length + ']('.length;
    box.setSelectionRange(url, url + 'https://'.length);
  } else {
    box.setSelectionRange(position, position + body.length);
  }
  box.dispatchEvent(new Event('input', { bubbles: true }));
};

/**
 * @typedef {Pick<TextFieldProps, 'label'|'value'|'onInput'|'hint'|'error'|'required'|'rows'|'placeholder'|'spellcheck'> &
 * Pick<MarkdownProps, 'onTaskToggle'|'softBreaks'> & {
 * toolbar?:boolean, limit?:number, compact?:boolean,
 * inputRef?:{current:HTMLTextAreaElement|null},
 * textarea?: Record<string,unknown>
 * }} MarkdownFieldProps
 */

/**
 * Mount with the current draft and suspend task edits during the debounce.
 * @param {MarkdownFieldProps} props - Draft and display options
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

/** @param {{inputRef:{current:HTMLTextAreaElement|null}}} props - Selection to format */
const Toolbar = ({ inputRef }) =>
  html`<div class="md-tools" role="group" aria-label="Formatting">
    ${formats.map(
      format =>
        html`<${Tooltip}
          content=${format[3] ? `${format[0]} (Ctrl/⌘+${format[3].toUpperCase()})` : format[0]}
          toggleOnClick=${false}
          ><button
            type="button"
            aria-label=${format[0]}
            onClick=${() => inputRef.current && applyFormat(inputRef.current, format)}
          >
            ${format[1]}
          </button><//
        >`
    )}
  </div>`;

/** @param {MarkdownFieldProps} props - Controlled draft and preferred height */
const useEditor = props => {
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

  /** @param {KeyboardEvent} event - Editor shortcuts */
  const shortcut = event => {
    if (
      !(event.metaKey || event.ctrlKey) ||
      event.altKey ||
      event.isComposing
    ) {
      return;
    }
    const key = event.key.toLowerCase();
    const box = inputRef.current;
    if (event.shiftKey && key === 'p') {
      event.preventDefault();
      setActive(writing ? preview : write);
      queueMicrotask(() =>
        writing
          ? document.getElementById(`tab-${preview}`)?.focus()
          : box?.focus()
      );
      return;
    }
    const format = formats.find(entry => entry[3] === key);
    if (box && event.target === box && format && !event.shiftKey) {
      event.preventDefault();
      applyFormat(box, format);
    }
  };
  return { inputRef, write, preview, writing, active, setActive, shortcut };
};

/**
 * @param {MarkdownFieldProps & {wiring:Record<string,any>}} props - Control and accessible label wiring
 */
const Editor = props => {
  const { inputRef, write, preview, writing, active, setActive, shortcut } =
    useEditor(props);
  const { value, limit, rows = 4, wiring } = props;
  return html`<div class="md-editor" onKeyDown=${shortcut}>
    <div class="md-editor-head">
      <${Tabs}
        tabs=${[
          { id: write, label: 'Write' },
          { id: preview, label: 'Preview' },
        ]}
        value=${active}
        onChange=${setActive}
        label="Markdown editor"
      />
      ${writing && props.toolbar !== false && html`<${Toolbar} inputRef=${inputRef} />`}
    </div>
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
        onInput=${(/** @type {Event} */ event) => props.onInput(/** @type {HTMLTextAreaElement} */ (event.currentTarget).value)}
        ...${props.textarea}
      ></textarea>
    </div>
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
    <div class="md-editor-foot">
      <span
        >${value.length}${limit ? ` / ${limit}` : ''} characters · up to
        ${new TextEncoder().encode(value).length} tokens</span
      >
      <${MarkdownHelpLink} />
    </div>
  </div>`;
};

/**
 * Keep the controlled textarea mounted so switching tabs preserves selections.
 * @param {MarkdownFieldProps} props - Draft, label and validation
 */
export const MarkdownField = props =>
  html`<${Field}
    label=${props.label}
    hint=${props.hint}
    error=${props.error}
    required=${props.required}
  >
    ${(/** @type {Record<string,any>} */ wiring) => html`<${Editor} ...${props} wiring=${wiring} />`}
  <//>`;
