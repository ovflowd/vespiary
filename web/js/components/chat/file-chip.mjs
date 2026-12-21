import { useState } from 'preact/hooks';

import { bytes } from '../../lib/format.mjs';
import { classes, html } from '../../lib/html.mjs';
import { Modal } from '../dialog.mjs';
import { Icon } from '../icons.mjs';
import { SkeletonText } from '../skeleton.mjs';

/** @import { ChatFile, Markup } from '../../types.d.ts' */

/**
 * What a chip says under the file's name.
 *
 * @param {ChatFile} file - The file
 * @returns {string} Its state
 */
const chipDetail = file => {
  switch (file.state) {
    case 'uploading':
      return 'Uploading…';
    case 'failed':
      return file.error ?? 'Failed.';
    default:
      return bytes(file.upload?.size ?? 0);
  }
};

/**
 * One attached file: its preview once uploaded, its name and state, and a
 * button that takes it off.
 *
 * @param
 * {{ file: ChatFile, onEdit: () => void, onRemove: () => void, uploadSrc: (id: string) => string }}
 * props - The file, what removes it, and where uploads are served
 * @returns {Markup} The chip
 */
export const FileChip = ({ file, onRemove, onEdit, uploadSrc }) => {
  const [preview, setPreview] = useState(false);
  const image = file.state === 'ready' && file.upload?.kind === 'image';
  const icon = file.state === 'failed' ? 'alert' : 'attach';

  return html`<li
    class=${classes('chat-chip', file.state === 'failed' && 'failed')}
  >
    ${
      image
        ? html`<img src=${uploadSrc(file.upload?.id ?? '')} alt="" />`
        : html`<span class="chat-chip-icon">
            ${file.state === 'uploading' ? html`<${SkeletonText} count=${1} label="" />` : html`<${Icon} name=${icon} />`}
          </span>`
    }
    <div class="chat-chip-text">
      ${
        file.snippet
          ? html`<button
                type="button"
                class="ghost small truncate"
                aria-label=${`Preview ${file.name}`}
                onClick=${() => setPreview(true)}
              >
                ${file.name}
              </button>
              <${Modal}
                open=${preview}
                title=${file.name}
                onClose=${() => setPreview(false)}
              >
                <button type="button" onClick=${onEdit}>Edit in message</button>
                <pre tabindex="0">${file.snippet}</pre>
              <//>`
          : html`<span class="truncate">${file.name}</span>`
      }
      <span class="small muted">${chipDetail(file)}</span>
    </div>
    <button
      type="button"
      class="ghost icon small"
      aria-label=${`Remove ${file.name}`}
      onClick=${onRemove}
    >
      <${Icon} name="close" />
    </button>
  </li>`;
};
