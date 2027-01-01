import { quoted } from '../lib/actors.mjs';
import { html } from '../lib/html.mjs';
import { previewLink } from '../lib/job-references.mjs';
import { scopes } from '../lib/memory-filters.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { authState } from '../lib/session.mjs';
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

/** @import { Project } from './project-link.mjs' */
/** @import { Markup } from '../types.d.ts' */

/** @param {string} scope - Where a memory counts
 * @returns {string|undefined} That for one memory, e.g. `Project` */
const scopeLabel = scope =>
  scope === 'project'
    ? 'Project'
    : scopes.find(({ value }) => value === scope)?.label;

/** @typedef {{item:any,edit?:(item:any)=>void,history?:(item:any)=>void,change:(action:string,item:any)=>unknown,denied?:string|null}} ActionProps */

/** The icon buttons of one memory, the same wherever it shows.
 * @param {ActionProps} props - Allowed operations, and why none may run now
 * @returns {Markup} The row of actions its state allows
 */
export const MemoryActions = ({ item, edit, history, change, denied }) => {
  const pending = item.status === 'pending';
  /** @param {string} command - Service command
   * @param {string} name - Tooltip
   * @param {string} icon - Action icon
   * @returns {Markup} Markup for the row action.
   */
  const action = (command, name, icon) =>
    html`<${RowAction}
      label=${`${name} ${item.title}`}
      title=${name}
      icon=${icon}
      danger=${command === 'delete' || command === 'reject'}
      opensDialog=${command === 'delete' || (pending && command !== 'edit')}
      denied=${denied}
      onClick=${() => (command === 'edit' ? edit?.(item) : change(command, item))}
    />`;
  return html`<${RowActions}>
    ${pending && action('approve', 'Accept', 'check')}
    ${item.repeats && action('merge', 'Merge', 'git-merge')}
    ${edit && action('edit', 'Edit', 'edit')}
    ${item.status === 'active' && action('pin', item.pinned ? 'Unpin' : 'Pin', 'pin')}
    ${item.status === 'active' && action('archive', 'Archive', 'archive')}
    ${item.status === 'archived' && action('restore', 'Restore', 'undo')}
    ${
      item.versions && history
        ? html`<${RowAction}
            label=${`History of ${item.title}`}
            title="History"
            icon="clock"
            opensDialog=${true}
            denied=${denied}
            onClick=${() => history(item)}
          />`
        : null
    }
    ${pending ? action('reject', 'Discard', 'trash') : action('delete', 'Delete', 'trash')}
  <//>`;
};

/** @param {{author?:string,source?:string,sourceJobId?:string,sourceJobTitle?:string,openRouteLinksInNewTab?:boolean}} props - Recorded author and source
 * @returns {Markup} Who wrote the note, or the job that suggested it */
export const MemoryAuthor = ({
  author,
  source,
  sourceJobId,
  sourceJobTitle,
  openRouteLinksInNewTab,
}) => {
  if (sourceJobId) {
    const link = html`<a
      class="truncate"
      href=${href(jobPath(sourceJobId))}
      target=${openRouteLinksInNewTab ? '_blank' : undefined}
      rel=${openRouteLinksInNewTab ? 'noopener' : undefined}
      >${sourceJobTitle ? `job ${quoted(workTitle(sourceJobTitle))}` : 'a job'}</a
    >`;
    return html`<span class="memory-source"
      ><span>Suggested by</span>${' '}${previewLink(sourceJobId, link)}</span
    >`;
  }
  const viewer = authState.value?.user?.person;
  const self = viewer && author === `person:${viewer.id}` ? viewer : null;
  return html`<span class="memory-source"
    ><span>${source === 'import' ? 'Imported by' : 'By'}</span>${' '}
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

/** @param {{tags?:string[]}} props - A memory's tags
 * @returns {Markup} One chip for each */
export const MemoryTags = ({ tags = [] }) =>
  html`${tags.map(tag => html`<span class="chip">${tag}</span>`)}`;

/** Where a memory counts, who wrote it and how it is used.
 * @param {{item:any,projects?:Project[],openRouteLinksInNewTab?:boolean}} props - Memory and readable projects
 * @returns {Markup} The line under its text
 */
export const MemoryMeta = ({ item, projects = [], openRouteLinksInNewTab }) =>
  html`<div class="row small muted memory-meta">
    <${Badge}
      plain=${true}
      tone=${item.scope === 'project' ? 'info' : 'neutral'}
      >${scopeLabel(item.scope)}<//
    >
    ${item.pinned ? html`<${Badge} icon="pin" tone="warn">Pinned<//>` : null}
    ${item.projectName ? html`<${ProjectLink} project=${projects.find(p => p.id === item.projectId)} fallback=${item.projectName} newTab=${openRouteLinksInNewTab} />` : null}
    <${MemoryAuthor}
      ...${item}
      openRouteLinksInNewTab=${openRouteLinksInNewTab}
    />
    <${MemoryTags} tags=${item.tags} />
    <${Usage} item=${item} />
  </div>`;

/** What to check in a memory before a button puts it to use.
 * @param {{item:any}} props - Memory
 * @returns {Markup} The notes that apply, above its text
 */
export const MemoryWarnings = ({ item }) =>
  html`${item.needsReview ? html`<strong>Needs review. Edit and save this memory before it can appear in automatic context.</strong>` : null}
  ${item.reviewerId ? html`<p class="small muted">Only you can see this. Its job read your notes in Mine, so check it for personal details. ${item.repeats ? 'Accepting or merging' : 'Accepting'} shares it with ${item.scope === 'project' ? 'everyone in the project' : 'everyone'}.</p>` : null}`;

/** Say which note this one repeats; the Merge button folds them.
 * @param {{item:any}} props - Memory
 * @returns {Markup|null} What a merge does */
export const MemoryRepeats = ({ item }) =>
  item.repeats
    ? html`<p class="memory-repeats small">
        Says nearly the same as <strong>${item.repeats.title}</strong>. Merge
        puts this text below that one and archives this note.
      </p>`
    : null;

/** Show the exact text a button here would put to use. Rendered Markdown can
 * leave parts out, such as unused footnotes and link definitions.
 * @param {{item:any,openRouteLinksInNewTab?:boolean}} props - Memory and link behavior
 * @returns {Markup} The clamped Markdown of a note in use, else its exact text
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

/** One memory, in the list, in its history and in the dialogs that ask.
 * @param {{item:any,title?:Markup,actions?:Markup,meta?:Markup,projects?:Project[],openRouteLinksInNewTab?:boolean}} props - Memory, what may be done and another meta line
 * @returns {Markup} Its title, notes, text and meta line
 */
export const MemoryCard = ({
  item,
  title = item.title,
  actions,
  meta,
  projects,
  openRouteLinksInNewTab,
}) =>
  html`<${Card}
    class="memory-card break-anywhere"
    title=${title}
    actions=${actions}
  >
    <${MemoryWarnings} item=${item} />
    <${Body} item=${item} openRouteLinksInNewTab=${openRouteLinksInNewTab} />
    <${MemoryRepeats} item=${item} />
    ${meta ?? html`<${MemoryMeta} item=${item} projects=${projects} openRouteLinksInNewTab=${openRouteLinksInNewTab} />`}
  <//>`;
