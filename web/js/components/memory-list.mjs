import { html } from '../lib/html.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { ProjectLink } from './project-link.mjs';
import { Tooltip } from './tooltip.mjs';
import { Card, Empty } from './ui.mjs';
import { UserLink } from './user-link.mjs';

/**
 * Render reference text literally, including markdown and links.
 * @param {{projects?:import('./project-link.mjs').Project[],items:any[],editable:boolean,edit:(item:any)=>void,change:(action:string,item:any)=>void}} props - Page of memories and allowed actions
 */
export const MemoryList = ({ projects = [], items, editable, edit, change }) =>
  items.length
    ? html`<div class="integration-grid">
        ${items.map(
          item =>
            html` <${Card} key=${item.id} title=${item.title}>
              <div class="stack">
                <div class="row between small muted">
                  <span
                    >${item.pinned ? 'Pinned · ' : ''}${item.source}${item.author ? html` by <${UserLink} actor=${item.author} via="web" />` : null}
                    · ${item.status}</span
                  >
                  <${Tooltip} content=${`Used in ${item.uses} jobs`}
                    ><span tabindex="0">${item.uses} jobs</span><//
                  >
                </div>
                ${item.projectName ? html`<strong><${ProjectLink} project=${projects.find(p => p.id === item.projectId)} fallback=${item.projectName} /></strong>` : null}
                ${item.sourceJobId ? html`<a href=${href(jobPath(item.sourceJobId))}>Source job ${item.sourceJobId}</a>` : null}
                ${item.needsReview ? html`<strong>Needs review. Edit and save this memory before it can appear in automatic context.</strong>` : null}
                <pre>${item.body}</pre>
                ${item.tags.length ? html`<div class="muted small">${item.tags.join(' · ')}</div>` : null}
                ${
                  editable
                    ? html`<div class="actions">
                        <button type="button" onClick=${() => edit(item)}>
                          Edit
                        </button>
                        ${item.status === 'pending' ? html`<button class="primary" type="button" onClick=${() => change('approve', item)}>Approve</button><button type="button" onClick=${() => change('reject', item)}>Reject</button>` : null}${item.status === 'active' ? html`<button type="button" onClick=${() => change('pin', item)}>${item.pinned ? 'Unpin' : 'Pin'}</button><button type="button" onClick=${() => change('archive', item)}>Archive</button>` : null}
                        <button
                          type="button"
                          onClick=${() => change('delete', item)}
                        >
                          Delete
                        </button>
                      </div>`
                    : null
                }
              </div><//
            >`
        )}
      </div>`
    : html`<${Empty} title="No memories here"
        >Try a different filter or scope.<//
      >`;
