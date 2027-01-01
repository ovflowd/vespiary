import { html } from '../lib/html.mjs';
import { MemoryActions, MemoryCard } from './memory-card.mjs';
import { useMemorySelection } from './memory-selection.mjs';

/** @import { Pages } from '../lib/bulk.mjs' */
/** @import { Project } from './project-link.mjs' */
/** @import { Markup } from '../types.d.ts' */

/** @typedef {{projects?:Project[],items:any[],pages?:Pages<any>,applyBatch?:(items:any[],action:string)=>Promise<void>,admin?:boolean,personal?:boolean,edit?:(item:any)=>void,history?:(item:any)=>void,change?:(action:string,item:any)=>unknown,openRouteLinksInNewTab?:boolean}} ListProps */

/** Show references and their review state.
 * @param {ListProps} props - Visible records and allowed actions
 * @returns {Markup} The selection bar and one card for each memory
 */
export const MemoryList = ({
  items,
  pages,
  projects = [],
  admin,
  personal,
  edit,
  history,
  change,
  openRouteLinksInNewTab,
  applyBatch,
}) => {
  const bulk = useMemorySelection({
    items,
    pages,
    personal,
    admin,
    applyBatch,
  });
  return html`${bulk.bar}
    <div class="memory-list">
      ${items.map(item => {
        const writable = item.scope === 'person' ? personal : admin;
        return html`<${MemoryCard}
          key=${item.id}
          item=${item}
          projects=${projects}
          openRouteLinksInNewTab=${openRouteLinksInNewTab}
          title=${html`${bulk.check(item)} ${item.title}`}
          actions=${writable && edit && change ? html`<${MemoryActions} item=${item} edit=${edit} history=${history} change=${change} />` : null}
        />`;
      })}
    </div>`;
};
