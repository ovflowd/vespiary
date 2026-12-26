import { useRef, useState } from 'preact/hooks';

import {
  droppedFiles,
  filterFiles,
  walkFiles,
} from '../lib/file-selection.mjs';
import { html } from '../lib/html.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { countWords } from './count-label.mjs';
import { Icon } from './icons.mjs';
import { Badge } from './ui/badge.mjs';

/** @import {Candidate,Limits} from '../lib/file-selection.mjs' */
/** @import {Markup} from '../types.d.ts' */

/**
 * @param {number} size - Bytes
 * @returns {string} The human-readable file size.
 */
const sizeLabel = size =>
  size < 1000 ? `${size} B` : `${+(size / 1000).toFixed(1)} KB`;

/**
 * @param {{label:string,accept:string,locked:boolean,add:(files:File[])=>Promise<void>}} props - Native picker activation
 * @returns {Markup} Markup for “Choose files”.
 */
const Picker = ({ label, accept, locked, add }) => {
  /** @param {Event} event - Native picker change */
  const pick = event => {
    const input = /** @type {HTMLInputElement} */ (event.currentTarget);
    const picked = Array.from(input.files ?? []);
    input.value = '';
    if (picked.length) {
      void add(picked);
    }
  };

  const files = useRef(/** @type {HTMLInputElement|null} */ (null));
  const folder = useRef(/** @type {HTMLInputElement|null} */ (null));
  return html`
    <input
      hidden
      type="file"
      ref=${files}
      aria-label="Choose files"
      accept=${accept}
      multiple
      onChange=${pick}
    />
    <input
      hidden
      type="file"
      ref=${folder}
      aria-label="Choose folder"
      webkitdirectory=${true}
      multiple
      onChange=${pick}
    />
    <div class="file-picker">
      <button
        class="ghost"
        type="button"
        disabled=${locked}
        onClick=${() => files.current?.click()}
      >
        <${Icon} name="upload" />${label}
      </button>
      <button
        type="button"
        class="small ghost"
        disabled=${locked}
        onClick=${() => files.current?.click()}
      >
        Choose files
      </button>
      <button
        type="button"
        class="small ghost"
        disabled=${locked}
        onClick=${() => folder.current?.click()}
      >
        Choose folder
      </button>
    </div>
  `;
};

/** @template {Candidate} T
 * @param {{rows:T[],render:(row:T)=>Markup,onChange:(rows:T[])=>void,locked:boolean}} props - Selected files
 * @returns {Markup} Markup for the file summary, or no content when hidden.
 */
const Summary = ({ rows, render, onChange, locked }) => html`
  ${
    rows.length
      ? html`<ul class="file-summary">
          ${rows.map(
            (row, index) =>
              html`<li>
                <div>
                  <strong>${row.path}</strong>
                  ${row.file ? sizeLabel(row.file.size) : ''}
                  ${row.reason ? html`<${Badge} plain tone="warn">${row.reason}<//>` : null}
                  ${render(row)}
                </div>
                <${IconButton}
                  label=${`Remove ${row.path}`}
                  icon="close"
                  disabled=${locked}
                  onClick=${() => onChange(rows.filter((_, i) => i !== index))}
                />
              </li>`
          )}
        </ul>`
      : null
  }
`;

/**
 * @param {{rows:Candidate[],reading:boolean,locked:boolean,more:boolean,setMore:(value:boolean)=>void,clear:()=>void}} props - Selection controls
 * @returns {Markup} Markup for the row, or no content when hidden.
 */
const Controls = ({ rows, reading, locked, more, setMore, clear }) => {
  const kept = rows.filter(row => !row.reason && !row.skipped);
  const size = kept.reduce((sum, row) => sum + (row.file?.size ?? 0), 0);
  const summary = rows.length
    ? `${kept.length} ${countWords(kept.length, 'file')} · ${sizeLabel(size)} · ${rows.length - kept.length} skipped`
    : '';
  return html`
    <div class="row control-row">
      <span role="status">${reading ? 'Reading files…' : summary}</span>
      ${
        rows.length
          ? html`<button
                class="small ghost"
                type="button"
                disabled=${locked}
                aria-expanded=${more}
                onClick=${() => setMore(!more)}
              >
                Add more
              </button>
              <button
                class="small ghost"
                type="button"
                disabled=${locked}
                onClick=${() => {
                  setMore(false);
                  clear();
                }}
              >
                Clear
              </button>`
          : null
      }
    </div>
  `;
};

/** Keep picking and dropping on the same path, including subsequent additions.
 * @template {Candidate} T
 * @param {{label:string,accept:string,limits:Limits,rows:T[],onAdd:(files:Candidate[])=>Promise<void>,onChange:(files:T[])=>void,render:(row:T)=>Markup,disabled?:boolean,reading:boolean,setReading:(busy:boolean)=>void}} props - Selection and importer-specific details
 * @returns {Markup} Markup for the picker, or no content when hidden.
 */
export const FileDropZone = props => {
  const { rows, limits, onAdd, onChange, reading, setReading } = props;
  const [more, setMore] = useState(false);
  const [over, setOver] = useState(false);

  const locked = props.disabled || reading;
  /** @param {(File|FileSystemEntry)[]} roots - Browser selection */
  const add = async roots => {
    if (locked) {
      return;
    }
    setReading(true);
    try {
      const incoming = await walkFiles(roots, limits.maxDepth);
      await onAdd(filterFiles(rows, incoming, limits));
      setMore(false);
    } finally {
      setReading(false);
    }
  };
  /** @param {DragEvent} event - Drop inside the picker */
  const drop = event => {
    event.preventDefault();
    setOver(false);
    if (event.dataTransfer && !locked) {
      void add(droppedFiles(event.dataTransfer));
    }
  };
  return html`<div
    class=${over ? 'file-zone over' : 'file-zone'}
    onDragOver=${(/** @type {DragEvent} */ event) => {
      event.preventDefault();
      setOver(!locked);
    }}
    onDragLeave=${() => setOver(false)}
    onDrop=${drop}
  >
    ${
      !rows.length || more
        ? html`<${Picker}
            label=${props.label}
            accept=${props.accept}
            locked=${locked}
            add=${add}
          />`
        : null
    }
    <${Controls}
      rows=${rows}
      reading=${reading}
      locked=${locked}
      more=${more}
      setMore=${setMore}
      clear=${() => onChange([])}
    />
    <${Summary}
      rows=${rows}
      locked=${locked}
      render=${props.render}
      onChange=${onChange}
    />
  </div>`;
};
