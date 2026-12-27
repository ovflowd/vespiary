import { html } from '../lib/html.mjs';
import { DialogActions, Modal } from './dialog.mjs';
import { MarkdownField } from './markdown-field.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Where the note of an answer is written, only once someone asks to write one.
 * It goes on to the confirmation; closing it sends nothing, and whoever holds
 * the draft keeps it.
 *
 * @param {{title:string, note:string, onInput:(note:string)=>void, onSubmit:()=>void, onClose:()=>void}} props - The choice, its draft note and what follows
 * @returns {Markup} The dialog
 */
export const NoteDialog = ({ title, note, onInput, onSubmit, onClose }) =>
  html`<${Modal}
    open=${true}
    title=${title}
    size="lg"
    onClose=${onClose}
    onSubmit=${() => note.trim() && onSubmit()}
  >
    <div data-draft-retained="">
      <${MarkdownField}
        label="Note"
        value=${note}
        onInput=${onInput}
        rows=${5}
        limit=${4000}
        textarea=${{ maxlength: 4000, autofocus: true }}
      />
    </div>
    <${DialogActions}
      onCancel=${onClose}
      label="Continue"
      disabled=${!note.trim()}
    />
  <//>`;
