export const scopes = [
  { value: 'all', label: 'All' },
  { value: 'shared', label: 'Shared' },
  { value: 'project', label: 'Projects' },
  { value: 'person', label: 'Mine' },
];
export const statuses = [
  { value: 'active', label: 'Active' },
  { value: 'pending', label: 'Suggested' },
  { value: 'archived', label: 'Archived' },
];

/** Restore a job context link without forwarding arbitrary filter values.
 * @param {URLSearchParams} [query] - Memory page query
 * @returns {{ scope: string; status: string; project: string; id: string | undefined; search: string; tags: string[] }} The active memory filters read from the query string.
 */
export const memoryFilters = (query = new URLSearchParams()) => ({
  scope: scopes.find(s => s.value === query.get('scope'))?.value ?? 'all',
  status:
    statuses.find(s => s.value === query.get('status'))?.value ?? 'active',
  project: query.get('project') ?? '',
  id: query.get('id') || undefined,
  search: query.get('search') ?? '',
  tags: query.getAll('tag'),
});

/** @typedef {ReturnType<typeof memoryFilters>} Filters */

/** @param {Filters} filters - New view
 * @param {URLSearchParams} current - Current page and row preference
 * @returns {URLSearchParams} First page of the new view
 */
export function memoryParams(filters, current) {
  const next = new URLSearchParams();
  for (const key of ['rows', 'size']) {
    const value = current.get(key);
    if (value) {
      next.set(key, value);
    }
  }
  const { scope, status, project, search, tags } = filters;
  if (scope !== 'all') {
    next.set('scope', scope);
  }
  if (status !== 'active') {
    next.set('status', status);
  }
  if (project) {
    next.set('project', project);
  }
  if (search) {
    next.set('search', search);
  }
  for (const tag of tags) {
    next.append('tag', tag);
  }
  return next;
}

/** How many filters besides the search narrow the list, a tag at a time.
 * @param {Filters} filters - Applied controls
 * @returns {number} Their number
 */
export const activeFilters = ({ scope, status, project, id, tags }) =>
  [
    scope !== 'all',
    status !== 'active',
    scope === 'project' && project,
    id,
  ].filter(Boolean).length + tags.length;

/** Any explicit filter change releases the single-note constraint.
 * @param {Filters} current - Current filters
 * @param {Partial<Filters>} patch - Changed fields
 * @returns {{ id: undefined; scope: string; status: string; project: string; search: string; tags: string[] }} The updated filters with any selected memory cleared.
 */
export const changeFilters = (current, patch) => ({
  ...current,
  ...patch,
  id: undefined,
});

/** Only constrain project notes by the remembered project selection.
 * @param {Filters} filters - Applied controls
 * @returns {{ action: string; status: string; id: string | undefined; search: string; tags: string[]; scope: string | undefined; projectId: string | undefined }} The request payload for listing memories in the chosen scope.
 */
export const memoryQuery = ({ scope, status, project, id, search, tags }) => ({
  action: 'list',
  status,
  id,
  search,
  tags,
  scope: scope === 'all' ? undefined : scope,
  projectId: scope === 'project' && project ? project : undefined,
});

/**
 * @param {Filters} filters - Current filters
 * @returns {boolean} Whether any filter differs from the default active view.
 */
export const isFiltered = ({ scope, status, id, search, tags }) =>
  Boolean(
    scope !== 'all' || status !== 'active' || id || search || tags.length
  );

/** Count each scope in the current status and suggestions in the current scope.
 * @param {Filters} filters - Applied controls
 * @param {{scope:string,status:string,projectId?:string,count:number}[]} groups - Visible totals
 * @returns {Record<string, number>} Memory counts keyed by the available scopes.
 */
export const memoryCounts = ({ scope, status, project }, groups) => {
  const counts = /** @type {Record<string,number>} */ ({
    all: 0,
    shared: 0,
    project: 0,
    person: 0,
    pending: 0,
  });
  for (const group of groups) {
    const matches =
      group.scope !== 'project' || !project || group.projectId === project;
    if (group.status === status) {
      counts.all += group.count;
      if (matches) {
        counts[group.scope] += group.count;
      }
    }
    if (
      group.status === 'pending' &&
      (scope === 'all' || (scope === group.scope && matches))
    ) {
      counts.pending += group.count;
    }
  }
  return counts;
};

/** Choose a writable destination when the visible list spans multiple scopes.
 * @param {string} scope - Selected scope
 * @param {boolean} admin - Can write shared and project notes
 * @param {boolean} personal - Can write personal notes
 * @returns {"person" | "project" | "shared" | null} The destination scope for saving a memory, or null if unavailable.
 */
export const writableScope = (scope, admin, personal) => {
  if (scope === 'person' || (scope === 'all' && !admin)) {
    return personal ? 'person' : null;
  }
  if (!admin) {
    return null;
  }
  return scope === 'project' ? 'project' : 'shared';
};

/** What a button on a card sends. A person approves or merges the text shown.
 * @param {string} action - Row operation
 * @param {any} item - Target memory
 * @returns {{ action: string; id: any; pinned: boolean | undefined; revision: any; into: { id: any; revision: any } | undefined }} The action payload with the fields required by the selected command.
 */
export const memoryCommand = (action, { id, pinned, revision, repeats }) => ({
  action,
  id,
  pinned: action === 'pin' ? !pinned : undefined,
  revision: ['approve', 'merge'].includes(action) ? revision : undefined,
  into:
    action === 'merge'
      ? { id: repeats.id, revision: repeats.revision }
      : undefined,
});
