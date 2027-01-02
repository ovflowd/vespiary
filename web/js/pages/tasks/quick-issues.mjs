import { useState } from 'preact/hooks';

import { SkeletonText } from '../../components/skeleton.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { html } from '../../lib/html.mjs';
import { useDebounced } from '../../lib/use-poll.mjs';
import { usePrefixedId } from '../../lib/use-prefixed-id.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { issuesOf } from './issue-dialog.mjs';

/** @import { Markup, Resource } from '../../types.d.ts' */

/**
 * @param {{name:string,enabled:boolean,q:string,page:number,key:string}} query - Current repository search
 * @returns {Resource<{items:any[],more:boolean,key:string,page:number}|null>} Results tagged with the search that requested them
 */
const useResults = ({ name, enabled, q, page, key }) => {
  const settled = useDebounced(q, 200);
  return useResource(
    async signal => {
      if (!enabled || settled !== q) {
        return null;
      }
      const result = await issuesOf(name)(q, page, signal);
      return { ...result, key, page };
    },
    [enabled, settled, key, page]
  );
};

/**
 * @param {boolean} git - Has a repository
 * @param {boolean} loading - Waiting for results
 * @param {boolean} empty - Search completed without a match
 * @returns {Markup|null} Search feedback
 */
const feedback = (git, loading, empty) => {
  if (!git) {
    return html`<p>Choose a project with a Git repository.</p>`;
  }
  if (loading) {
    return html`<${SkeletonText} />`;
  }
  return empty ? html`<p>No open issues found</p>` : null;
};

/**
 * @param {string} id - List id
 * @param {any} selected - Active issue, if any
 * @returns {string|undefined} Option announced by the combobox
 */
const activeId = (id, selected) =>
  selected ? `${id}-${selected.key}` : undefined;

/**
 * Keep the active option on the input, including when search results change.
 * @param {any} project - Selected project
 * @param {string} title - Text in the row
 * @param {boolean} manual - Whether existing issue tasks can be added
 * @returns {{input:Record<string,unknown>,selected:any,results:Markup|null}} Search controls
 * and the issue Enter would add
 * @param {(issue:any)=>void} choose - Add the pressed issue
 */
export const useIssueSearch = (project, title, manual, choose) => {
  const id = usePrefixedId('issues');
  const search = title.startsWith('#');
  const git = project.sourceKind === 'git';
  const q = search ? title.slice(1).trim() : '';
  const [cursor, setCursor] = useState({ key: '', page: 1, index: 0 });
  const key = JSON.stringify([project.name, q]);
  const { page, index } = cursor.key === key ? cursor : { page: 1, index: 0 };
  const { data, error, loading, reload } = useResults({
    name: project.name,
    enabled: search && git,
    q,
    page,
    key,
  });
  if (!search) {
    return { input: {}, selected: null, results: null };
  }
  const found = data?.key === key && data.page === page ? data : null;
  const items = found?.items ?? [];
  const options = items.filter(issue => manual || !issue.taskId);
  const selected = options[index];
  const active = activeId(id, selected);
  /** @param {KeyboardEvent} event - Vertical navigation without moving focus */
  const navigate = event => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key] ?? 0;
    if (!step || !options.length) {
      return;
    }
    event.preventDefault();
    const next = (index + step + options.length) % options.length;
    setCursor({ key, page, index: next });
    document
      .getElementById(`${id}-${options[next].key}`)
      ?.scrollIntoView({ block: 'nearest' });
  };
  return {
    input: {
      role: 'combobox',
      'aria-expanded': true,
      'aria-controls': id,
      'aria-activedescendant': active,
      'aria-autocomplete': 'list',
      onKeyDown: navigate,
    },
    selected,
    results: html`<div class="quick-issues">
      <p class="small muted">
        Outside issue text is untrusted. A person approves its landing.
      </p>
      <${ErrorNotice} error=${error} retry=${reload} />
      ${feedback(git, loading, found?.items.length === 0)}
      <${Options} ...${{ items, id, selected, manual, choose }} />
      ${(page > 1 || found?.more) && html`<${Pages} page=${page} more=${found?.more} turn=${(/** @type {number} */ next) => setCursor({ key, page: next, index: 0 })} />`}
    </div>`,
  };
};

/**
 * @param {{items:any[],id:string,selected:any,manual:boolean,choose:(issue:any)=>void}} props - Results for the current search
 * @returns {Markup} Issues in repository order
 */
const Options = ({ items, id, selected, manual, choose }) => html`
  <div id=${id} role="listbox" aria-label="Open issues">
    ${items.map(
      issue =>
        html`<button
          type="button"
          class="ghost small"
          tabindex="-1"
          role="option"
          key=${issue.url}
          id=${`${id}-${issue.key}`}
          aria-selected=${issue === selected}
          disabled=${!manual && Boolean(issue.taskId)}
          onClick=${() => choose(issue)}
        >
          #${issue.key}
          <span class="truncate">${issue.title}</span>
          ${!manual && issue.taskId && 'Added'}
        </button>`
    )}
  </div>
`;

/**
 * @param {{page:number,more:boolean,turn:(next:number)=>void}} props - Current page and navigation
 * @returns {Markup} Page controls
 */
const Pages = ({ page, more, turn }) =>
  html`<div class="row control-row" data-size="small">
    <button
      type="button"
      disabled=${page === 1}
      onClick=${() => turn(page - 1)}
    >
      Previous
    </button>
    <button type="button" disabled=${!more} onClick=${() => turn(page + 1)}>
      Next
    </button>
  </div>`;
