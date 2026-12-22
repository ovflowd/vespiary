import { useRef } from 'preact/hooks';

import { useBulk } from '../lib/bulk.mjs';
import { html } from '../lib/html.mjs';
import { previewLink } from '../lib/job-references.mjs';
import { scopes } from '../lib/memory-filters.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { authState } from '../lib/session.mjs';
import { ActionButton } from './buttons.mjs';
import { ClampedMarkdown } from './markdown.mjs';
import { ProjectLink } from './project-link.mjs';
import { RowAction, RowActions } from './row-actions.mjs';
import { Snippet } from './snippet.mjs';
import { Badge, Card, Time } from './ui.mjs';
import { UserLink } from './user-link.mjs';

/** @typedef {{projects?:import('./project-link.mjs').Project[],items:any[],pages?:import('../lib/bulk.mjs').Pages<any>,remove?:(items:any[])=>Promise<void>,admin?:boolean,personal?:boolean,edit?:(item:any)=>void,history?:(item:any)=>void,change?:(action:string,item:any)=>unknown,openRouteLinksInNewTab?:boolean}} ListProps */

/** @param {{item:any,edit:(item:any)=>void,history?:(item:any)=>void,change:(action:string,item:any)=>unknown}} props - Allowed row operations */
const Actions = ({ item, edit, history, change }) => {
  /** @param {string} command - Service command
   * @param {string} label - Tooltip
   * @param {string} icon - Action icon
   */
  const action = (command, label, icon = command) =>
    html`<${RowAction}
      label=${`${label} ${item.title}`}
      title=${label}
      icon=${icon}
      danger=${command === 'delete'}
      onClick=${() => (command === 'edit' ? edit(item) : change(command, item))}
    />`;
  return html`<${RowActions}>
    ${
      item.status === 'pending'
        ? html`
            <${ActionButton}
              class="small primary"
              onClick=${() => change('approve', item)}
              >Accept<//
            >
            <button type="button" class="small" onClick=${() => edit(item)}>
              Edit
            </button>
            <${ActionButton}
              class="small ghost destructive"
              onClick=${() => change('reject', item)}
              >Discard<//
            >
          `
        : action('edit', 'Edit')
    }
    ${item.status === 'active' ? html`${action('pin', item.pinned ? 'Unpin' : 'Pin')}${action('archive', 'Archive')}` : null}
    ${item.status === 'archived' ? action('restore', 'Restore', 'undo') : null}
    ${
      item.versions && history
        ? html`<${RowAction}
            label=${`History of ${item.title}`}
            title="History"
            icon="clock"
            opensDialog=${true}
            onClick=${() => history(item)}
          />`
        : null
    }
    ${action('delete', 'Delete', 'trash')}
  <//>`;
};

/** @param {{author?:string,source?:string}} props - Recorded author and source */
export const MemoryAuthor = ({ author, source }) => {
  const viewer = authState.value?.user?.person;
  const self = viewer && author === `person:${viewer.id}` ? viewer : null;
  return html`<span
    >By
    <${UserLink}
      actor=${author}
      personId=${self?.id}
      name=${self?.name ?? (author ? undefined : source)}
      via="web"
  /></span>`;
};

/** Show the exact text a button here would put to use. Rendered Markdown can
 * leave parts out, such as unused footnotes and link definitions.
 * @param {{item:any,openRouteLinksInNewTab?:boolean}} props - Memory and link behavior
 */
const Body = ({ item, openRouteLinksInNewTab }) =>
  item.status === 'active'
    ? html`<${ClampedMarkdown}
        body=${item.body}
        openRouteLinksInNewTab=${openRouteLinksInNewTab}
      />`
    : html`<${Snippet}
        text=${item.body}
        caption="Exact text"
        compact=${true}
      />`;

/** @param {ListProps} props - Writable memories on this page */
function useMemorySelection({ items, pages, personal, admin, remove }) {
  const bulk = useBulk(
    'memories',
    pages ?? items,
    i => i.id,
    i => i.title
  );
  /** @param {any} item - Memory row */
  const writable = item => (item.scope === 'person' ? personal : admin);
  const allowed = bulk.selected.every(writable);
  const allAllowed = items.every(writable);
  const confirmed = useRef(/** @type {any[]} */ ([]));
  return {
    check: bulk.check,
    bar: bulk.bar(
      [],
      remove && allowed
        ? {
            description:
              'Permanently remove these memories and their contents.',
            allReason: allAllowed ? undefined : 'Some memories are read-only.',
            /** @param {boolean} all - Include remaining pages */
            preview: async all => {
              let targets = bulk.selected;
              if (all) {
                targets = await bulk.allRows();
              }
              if (!targets.every(writable)) {
                throw new Error('Some memories are read-only.');
              }
              confirmed.current = targets;
              return {
                count: targets.length,
                expected: JSON.stringify(targets.map(item => item.id)),
              };
            },
            /** @param {boolean} all - Entire filtered set
             * @param {string} [expected] - Reviewed ids */
            run: async (all, expected) => {
              const targets = all ? confirmed.current : bulk.selected;
              if (expected !== JSON.stringify(targets.map(item => item.id))) {
                throw new Error('Review the selection again.');
              }
              await remove(targets);
              bulk.clear();
            },
          }
        : undefined
    ),
  };
}
/** Show references and their review state.
 * @param {ListProps} props - Visible records and allowed actions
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
  remove,
}) => {
  const bulk = useMemorySelection({ items, pages, personal, admin, remove });
  return html`${bulk.bar}
    <div class="memory-list">
      ${items.map(item => {
        const writable = item.scope === 'person' ? personal : admin;
        const scope = scopes.find(s => s.value === item.scope)?.label;
        return html`<${Card}
          class="memory-card break-anywhere"
          key=${item.id}
          title=${html`${bulk.check(item)} ${item.title}`}
          actions=${writable && edit && change ? html`<${Actions} item=${item} edit=${edit} history=${history} change=${change} />` : null}
        >
          ${item.needsReview ? html`<strong>Needs review. Edit and save this memory before it can appear in automatic context.</strong>` : null}
          ${item.reviewerId ? html`<p class="small muted">Only you can see this. Its job read your notes in Mine, so check it for personal details. Accepting shares it with ${item.scope === 'project' ? 'everyone in the project' : 'everyone'}.</p>` : null}
          <${Body}
            item=${item}
            openRouteLinksInNewTab=${openRouteLinksInNewTab}
          />
          <div class="row small muted">
            <${Badge}
              plain=${true}
              tone=${item.scope === 'project' ? 'info' : 'neutral'}
              >${scope}<//
            >
            ${item.pinned ? html`<${Badge} icon="pin" tone="warn">Pinned<//>` : null}
            ${item.projectName ? html`<${ProjectLink} project=${projects.find(p => p.id === item.projectId)} fallback=${item.projectName} />` : null}
            <${MemoryAuthor} author=${item.author} source=${item.source} />
            ${item.source !== 'person' ? html`<span>${item.source}</span>` : null}
            ${item.sourceJobId ? previewLink(item.sourceJobId, html`<a href=${href(jobPath(item.sourceJobId))}>Source job ${item.sourceJobId}</a>`) : null}
            ${item.tags.map((/** @type {string} */ tag) => html`<span class="chip">${tag}</span>`)}
            <span class="memory-usage"
              >${item.uses} ${item.uses === 1 ? 'job' : 'jobs'} · Last used
              <${Time} at=${item.lastUsed}
            /></span>
          </div>
        <//>`;
      })}
    </div>`;
};
