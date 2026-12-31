import {
  MemoryActions,
  MemoryMeta,
  MemoryRepeats,
  MemoryWarnings,
} from '../../components/memory-card.mjs';
import { html } from '../../lib/html.mjs';

/** @import {Project} from '../../components/project-link.mjs' */
/** @import { Markup } from '../../types.d.ts' */

/** The actions, meta line and notes of a saved memory in its editor, as on its
 * card. An action closes the editor, since it changes or removes what the
 * editor was opened on.
 * @param {{item:any,projects:Project[],denied?:string|null,change?:(action:string,item:any)=>Promise<boolean>,history?:(item:any)=>void,close:()=>void}} props - Memory, the card's operations and why none may run now
 * @returns {Markup} What the memory is and what may be done with it
 */
export const SavedMemory = ({
  item,
  projects,
  denied,
  change,
  history,
  close,
}) =>
  html`<div class="memory-bar">
      ${
        change &&
        html`<${MemoryActions}
          item=${item}
          denied=${denied}
          history=${
            history &&
            ((/** @type {any} */ target) => {
              close();
              history(target);
            })
          }
          change=${async (
            /** @type {string} */ action,
            /** @type {any} */ target
          ) => {
            const changed = await change(action, target);
            if (changed) {
              close();
            }
          }}
        />`
      }
      <${MemoryMeta}
        item=${{ ...item, tags: [] }}
        projects=${projects}
        openRouteLinksInNewTab=${true}
      />
    </div>
    <${MemoryWarnings} item=${item} />
    <${MemoryRepeats} item=${item} />`;
