import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { Modal } from './dialog.mjs';
import { MemoryAuthor } from './memory-list.mjs';
import { SkeletonCard } from './skeleton.mjs';
import { Snippet } from './snippet.mjs';
import { Card } from './ui/card.mjs';
import { ErrorNotice } from './ui/error-notice.mjs';
import { Time } from './ui/time.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @typedef {{version:number,title:string,body:string,tags:string[],actor:string,replacedAt:number}} Version */

/** Compare earlier texts of a memory and put one back.
 * @param {{item:{id:string,title:string},close:()=>void,done:()=>unknown}} props - Memory, dismissal and what follows a restore
 * @returns {Markup} Markup for “Memory history”, or no content when hidden.
 */
export const MemoryHistory = ({ item, close, done }) => {
  const list = useResource(
    signal =>
      api.post('/memories', { action: 'history', id: item.id }, { signal }),
    [item.id],
    { events: ['changed.memory'], intervalMs: 60_000 }
  );
  /** @param {number} version - Earlier text */
  const restore = async version => {
    await api.post('/memories', { action: 'restore', id: item.id, version });
    close();
    await done();
  };
  return html`<${Modal}
    open=${true}
    size="lg"
    title="Memory history"
    onClose=${close}
  >
    <p class="small muted">
      Earlier texts of <strong>${item.title}</strong>. Restoring one keeps the
      current text here. To remove them for good, delete the memory.
    </p>
    <${ErrorNotice} error=${list.error} retry=${list.reload} />
    ${list.loading ? html`<${SkeletonCard} grid="memory-list" count=${2} label="Loading history" />` : null}
    <div class="memory-list">
      ${list.data?.versions.map(
        (/** @type {Version} */ entry) =>
          html`<${Card}
            class="memory-card break-anywhere"
            key=${entry.version}
            title=${entry.title}
            actions=${html`<${ActionButton}
              class="small"
              onClick=${() => restore(entry.version)}
              >Restore<//
            >`}
          >
            <${Snippet}
              text=${entry.body}
              caption="Exact text"
              compact=${true}
            />
            <div class="row small muted">
              ${entry.tags.map(tag => html`<span class="chip">${tag}</span>`)}
              <span>Replaced <${Time} at=${entry.replacedAt} /></span>
              <${MemoryAuthor} author=${entry.actor} />
            </div>
          <//>`
      )}
    </div>
  <//>`;
};
