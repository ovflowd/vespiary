import { useRef } from 'preact/hooks';

import { quoted } from '../lib/actors.mjs';
import { useBulk } from '../lib/bulk.mjs';
import { html } from '../lib/html.mjs';
import { previewLink } from '../lib/job-references.mjs';
import { scopes } from '../lib/memory-filters.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { authState } from '../lib/session.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { countWords } from './count-label.mjs';
import { ClampedMarkdown } from './markdown.mjs';
import { ProjectLink } from './project-link.mjs';
import { RowAction, RowActions } from './row-actions.mjs';
import { Snippet } from './snippet.mjs';
import { workTitle } from './truncated-text.mjs';
import { Badge } from './ui/badge.mjs';
import { Card } from './ui/card.mjs';
import { Time } from './ui/time.mjs';
import { UserLink } from './user-link.mjs';

/** @import { BulkAction } from './bulk-action-bar.mjs' */
/** @import { Pages } from '../lib/bulk.mjs' */
/** @import { Project } from './project-link.mjs' */
/** @import { Markup } from '../types.d.ts' */
/** @param {string} scope - Where a memory counts
 * @returns {string|undefined} That for one memory, e.g. `Project` */
const scopeLabel = scope =>
  scope === 'project'
    ? 'Project'
    : scopes.find(({ value }) => value === scope)?.label;

/** @typedef {{projects?:Project[],items:any[],pages?:Pages<any>,applyBatch?:(items:any[],action:string)=>Promise<void>,admin?:boolean,personal?:boolean,edit?:(item:any)=>void,history?:(item:any)=>void,change?:(action:string,item:any)=>unknown,openRouteLinksInNewTab?:boolean}} ListProps */

/**
 * @param {{item:any,edit:(item:any)=>void,history?:(item:any)=>void,change:(action:string,item:any)=>unknown}} props - Allowed row operations
 * @returns {Markup} Markup for “History”, or no content when hidden.
 */
const Actions = ({ item, edit, history, change }) => {
  /** @param {string} command - Service command
   * @param {string} label - Tooltip
   * @param {string} icon - Action icon
   * @returns {Markup} Markup for the row action.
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
              opensDialog
              onClick=${() => change('approve', item)}
              >Accept<//
            >
            <button type="button" class="small" onClick=${() => edit(item)}>
              Edit
            </button>
            <${ActionButton}
              class="small ghost destructive"
              opensDialog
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

/** @param {{author?:string,source?:string,sourceJobId?:string,sourceJobTitle?:string}} props - Recorded author and source
 * @returns {Markup} Who wrote the note, or the job that suggested it */
export const MemoryAuthor = ({
  author,
  source,
  sourceJobId,
  sourceJobTitle,
}) => {
  if (sourceJobId) {
    const link = html`<a class="truncate" href=${href(jobPath(sourceJobId))}
      >${sourceJobTitle ? `job ${quoted(workTitle(sourceJobTitle))}` : 'a job'}</a
    >`;
    return html`<span class="memory-source"
      >Suggested by ${previewLink(sourceJobId, link)}</span
    >`;
  }
  const viewer = authState.value?.user?.person;
  const self = viewer && author === `person:${viewer.id}` ? viewer : null;
  return html`<span
    >${source === 'import' ? 'Imported by' : 'By'}${' '}
    <${UserLink}
      actor=${author}
      personId=${self?.id}
      name=${self?.name ?? (author ? undefined : source)}
      via="web"
  /></span>`;
};

/** A suggestion has no use to count before a person accepts it.
 * @param {{item:any}} props - Memory
 * @returns {Markup|null} How many jobs received the note, and when last */
const Usage = ({ item }) => {
  if (item.status === 'pending') {
    return null;
  }
  const jobs = item.uses
    ? `${item.uses} ${countWords(item.uses, 'job')} · `
    : '';
  return html`<span class="memory-usage"
    >${item.lastUsed ? html`${jobs}Last used <${Time} at=${item.lastUsed} />` : 'Not used yet'}</span
  >`;
};

/** Offer to fold a note into the earlier one that says nearly the same.
 * @param {{item:any,merge?:()=>unknown}} props - Memory and its merge
 * @returns {Markup|null} What a merge does, and the button for it */
const Repeats = ({ item, merge }) =>
  item.repeats
    ? html`<div class="memory-repeats small">
        <p>
          Says nearly the same as <strong>${item.repeats.title}</strong>. Merge
          puts this text below that one and archives this note.
        </p>
        ${
          merge &&
          html`<${ActionButton}
            class="small"
            opensDialog=${item.status === 'pending'}
            onClick=${merge}
            >Merge<//
          >`
        }
      </div>`
    : null;

/** Show the exact text a button here would put to use. Rendered Markdown can
 * leave parts out, such as unused footnotes and link definitions.
 * @param {{item:any,openRouteLinksInNewTab?:boolean}} props - Memory and link behavior
 * @returns {Markup} Markup for the clamped markdown.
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

/**
 * @param {ListProps} props - Writable memories on this page
 * @returns {{ check: (row: any) => any; bar: any }} The row checkbox renderer and bulk controls for memories.
 */
function useMemorySelection({ items, pages, personal, admin, applyBatch }) {
  const bulk = useBulk(
    'memories',
    pages ?? items,
    i => i.id,
    i => i.title
  );
  /**
   * @param {any} item - Memory row
   * @returns {boolean | undefined} Whether the check passes for memory row.
   */
  const writable = item => (item.scope === 'person' ? personal : admin);
  const allowed = bulk.selected.every(writable);
  const actions = memoryActions(bulk, items, writable, applyBatch);
  const allAllowed = items.every(writable);
  const confirmed = useRef(/** @type {any[]} */ ([]));
  return {
    check: bulk.check,
    bar: bulk.bar(
      actions,
      applyBatch && allowed
        ? {
            description:
              'Permanently remove these memories and their contents.',
            allReason: allAllowed ? undefined : 'Some memories are read-only.',
            /**
             * @param {boolean} all - Include remaining pages
             * @returns {Promise<{ count: number; expected: string }>} Promise for the length.
             */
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
              await applyBatch(targets, 'delete');
              bulk.clear();
            },
          }
        : undefined
    ),
  };
}
/** Show references and their review state.
 * @param {ListProps} props - Visible records and allowed actions
 * @returns {Markup} Markup for the card, or no content when hidden.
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
        return html`<${Card}
          class="memory-card break-anywhere"
          key=${item.id}
          title=${html`${bulk.check(item)} ${item.title}`}
          actions=${writable && edit && change ? html`<${Actions} item=${item} edit=${edit} history=${history} change=${change} />` : null}
        >
          ${item.needsReview ? html`<strong>Needs review. Edit and save this memory before it can appear in automatic context.</strong>` : null}
          ${item.reviewerId ? html`<p class="small muted">Only you can see this. Its job read your notes in Mine, so check it for personal details. ${item.repeats ? 'Accepting or merging' : 'Accepting'} shares it with ${item.scope === 'project' ? 'everyone in the project' : 'everyone'}.</p>` : null}
          <${Body}
            item=${item}
            openRouteLinksInNewTab=${openRouteLinksInNewTab}
          />
          <${Repeats}
            item=${item}
            merge=${writable && change ? () => change('merge', item) : undefined}
          />
          <div class="row small muted">
            <${Badge}
              plain=${true}
              tone=${item.scope === 'project' ? 'info' : 'neutral'}
              >${scopeLabel(item.scope)}<//
            >
            ${item.pinned ? html`<${Badge} icon="pin" tone="warn">Pinned<//>` : null}
            ${item.projectName ? html`<${ProjectLink} project=${projects.find(p => p.id === item.projectId)} fallback=${item.projectName} />` : null}
            <${MemoryAuthor} ...${item} />
            ${item.tags.map((/** @type {string} */ tag) => html`<span class="chip">${tag}</span>`)}
            <${Usage} item=${item} />
          </div>
        <//>`;
      })}
    </div>`;
};

/** @param {{selected:any[],clear:()=>void}} bulk - Captured selection
 * @param {any[]} items - Visible memories
 * @param {(item:any)=>boolean|undefined} writable - Row permission
 * @param {ListProps['applyBatch']} applyBatch - Batch writer
 * @returns {BulkAction[]} Permitted state changes */
function memoryActions(bulk, items, writable, applyBatch) {
  /** @param {string} label - Command name
   * @param {string} icon - Command icon
   * @param {string} action - Existing memory command
   * @param {(item:any)=>boolean} eligible - Same states as row actions
   * @returns {BulkAction} Counted command */
  function command(label, icon, action, eligible) {
    const targets = bulk.selected.filter(
      item => writable(item) && eligible(item)
    );
    return {
      label,
      icon,
      count: targets.length,
      reason: targets.length
        ? null
        : 'Select editable memories in the right state.',
      /** Apply the captured state once. */
      async run() {
        try {
          await applyBatch?.(targets, action);
        } finally {
          bulk.clear();
        }
      },
    };
  }
  return applyBatch && items.some(writable)
    ? [
        command(
          'Archive',
          'archive',
          'archive',
          item => item.status === 'active'
        ),
        command(
          'Restore',
          'undo',
          'restore',
          item => item.status === 'archived'
        ),
        command(
          'Pin',
          'pin',
          'pin',
          item => item.status === 'active' && !item.pinned
        ),
        command(
          'Unpin',
          'pin',
          'pin',
          item => item.status === 'active' && item.pinned
        ),
      ]
    : [];
}
