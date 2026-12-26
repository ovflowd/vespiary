import { useRef } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { Tooltip } from './tooltip.mjs';

const groups = [
  [
    ['Undo', 'undo', 'Z'],
    ['Redo', 'redo', 'Shift+Z'],
  ],
  [
    ['Heading', 'heading'],
    ['Bold', 'bold', 'B'],
    ['Italic', 'italic', 'I'],
    ['Strikethrough', 'strike'],
  ],
  [
    ['Quote', 'quote', '9'],
    ['Inline code', 'code', 'E'],
    ['Code block', 'terminal'],
    ['Link', 'link', 'K'],
    ['Image', 'image'],
  ],
  [
    ['Bulleted list', 'queue', 'Shift+8'],
    ['Numbered list', 'ordered', 'Shift+7'],
    ['Task list', 'approvals'],
  ],
  [
    ['Table', 'table'],
    ['Horizontal rule', 'minus'],
    ['Mention', 'mention'],
    ['Reference', 'hash'],
  ],
];

/** @import { Markup } from '../types.d.ts' */
/** @param {number} rows - Body rows
 * @param {number} columns - Column count
 * @returns {string} The grid layout setting appropriate to the requested column count.
 */
const table = (rows, columns) => {
  const row = `|${' Cell |'.repeat(columns)}`;
  return [
    `|${' Header |'.repeat(columns)}`,
    `|${' --- |'.repeat(columns)}`,
    ...Array(rows).fill(row),
  ].join('\n');
};

/**
 * @param {{menu:string,apply:(action:string,arg?:string)=>void,close:()=>void}} props - Active formatting choice
 * @returns {Markup} Markup for the tooltip, or no content when hidden.
 */
const Options = ({ menu, apply, close }) => {
  const field = useRef(/** @type {HTMLInputElement|null} */ (null));
  const language = menu === 'Code block';
  const label = language ? 'Language (optional)' : `${menu} URL`;
  /** @param {HTMLInputElement} input - Language or URL */
  const insert = input => {
    if (input.reportValidity()) {
      apply(menu, input.value.trim());
    }
  };
  if (menu === 'Heading') {
    return html`<div class="md-options">
      ${['Normal text', 'H1', 'H2', 'H3', 'H4'].map(level => html`<button type="button" onClick=${() => apply(level)}>${level}</button>`)}
    </div>`;
  }
  if (menu === 'Table') {
    return html`<div class="md-options md-grid">
      ${Array.from({ length: 36 }, (_, index) => {
        const rows = Math.floor(index / 6) + 1;
        const columns = (index % 6) + 1;
        const title = `${rows} rows by ${columns} columns`;
        return html`<${Tooltip} content=${title}
          ><button
            type="button"
            aria-label=${title}
            onClick=${() => apply(menu, table(rows, columns))}
          ></button
        ><//>`;
      })}
    </div>`;
  }
  return html`<div class="md-options">
    <input
      key=${menu}
      aria-label=${label}
      placeholder=${label}
      type=${language ? 'text' : 'url'}
      pattern=${language ? '[a-zA-Z0-9_+#.\\-]*' : 'https?://.+'}
      required=${!language}
      ref=${(/** @type {HTMLInputElement|null} */ node) => {
        field.current = node;
        node?.focus();
      }}
      onKeyDown=${(/** @type {KeyboardEvent} */ event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          insert(/** @type {HTMLInputElement} */ (event.currentTarget));
        }
      }}
    />
    <button
      type="button"
      onClick=${() => field.current && insert(field.current)}
    >
      Insert
    </button>
    <button type="button" onClick=${close}>Cancel</button>
  </div>`;
};

/**
 * @param {{editor:{menu:string,choose:(name:string)=>void,history:{undo:boolean,redo:boolean},apply:(action:string,arg?:string)=>void,close:()=>void}}} props - Active selection and history
 * @returns {Markup} Markup for “Formatting”.
 */
export const MarkdownToolbar = ({ editor }) => {
  const { menu, choose, history, apply, close } = editor;
  /**
   * @param {string[]} item - Action, icon and shortcut
   * @returns {Markup} Markup for the icon button.
   */
  const button = ([name, icon, key]) =>
    html`<${IconButton}
      bordered
      label=${name}
      icon=${icon}
      tooltip=${key ? `${name} (Ctrl/⌘+${key})` : name}
      disabled=${(name === 'Undo' && !history.undo) || (name === 'Redo' && !history.redo)}
      onMouseDown=${(/** @type {MouseEvent} */ e) => e.preventDefault()}
      onClick=${() => choose(name)}
    />`;
  return html`<div
    class="md-bar control-row"
    data-size="small"
    role="group"
    aria-label="Formatting"
  >
    ${groups.map(group => html`<div class="md-group">${group.map(button)}</div>`)}
    <div class="md-overflow">${button(['More formatting', 'more'])}</div>
    ${menu === 'More formatting' ? html`<div class="md-options">${groups.slice(2).flat().map(button)}</div>` : menu && html`<${Options} ...${{ menu, apply, close }} />`}
  </div>`;
};

/**
 * @param {KeyboardEvent} event - Platform shortcut
 * @returns {string | undefined} The shortcut label for the current platform, if configured.
 */
export const command = event => {
  const key = event.code?.startsWith('Digit')
    ? event.code.slice(5)
    : event.key.toUpperCase();
  if (key === 'Y') {
    return 'Redo';
  }
  if (key === 'P') {
    return 'Preview';
  }
  const chord = (event.shiftKey ? 'Shift+' : '') + key;
  return groups.flat().find(item => item[2] === chord)?.[0];
};
