/**
 * The sections of the Integrations page: Installed, then one per group, each at
 * `#/integrations/<id>`. Runners manages the pools of every kind, the `ci`
 * group's GitHub Actions pools among them. Models, the local model browser,
 * is no group of its own: its runtimes are agent integrations.
 */
export const SECTIONS = [
  { id: 'installed', icon: 'check', label: 'Installed', group: null },
  { id: 'agents', icon: 'accounts', label: 'Agents', group: 'agent' },
  { id: 'models', icon: 'chip', label: 'Models', group: null },
  { id: 'git', icon: 'git', label: 'Git', group: 'git' },
  { id: 'files', icon: 'projects', label: 'File remotes', group: 'file' },
  { id: 'runners', icon: 'runners', label: 'Runners', group: 'ci' },
  { id: 'chat', icon: 'chat', label: 'Chat', group: 'chat' },
  {
    id: 'marketplace',
    icon: 'integrations',
    label: 'Marketplace',
    group: null,
  },
];

/** What each group is called on the page. */
export const GROUP_TITLES = /** @type {Record<string, string>} */ ({
  agent: 'Agents',
  git: 'Git hosts',
  file: 'File remotes',
  ci: 'Runners',
  chat: 'Chat',
});

/** What the filters of the inventory and its history call each category. */
export const CATEGORIES = /** @type {Record<string, string>} */ ({
  models: 'Models',
  ...GROUP_TITLES,
  servers: 'MCP servers',
  skills: 'Skills',
});

/**
 * The section that manages a group.
 *
 * @param {string} group - `agent`, `git`, `file`, `ci` or `chat`
 * @returns {string} The section id
 */
export const sectionOf = group =>
  SECTIONS.find(section => section.group === group)?.id ?? 'all';

/**
 * The dashboard path of a section.
 *
 * @param {string} section - The section id
 * @returns {string} `/integrations` or `/integrations/<section>`
 */
export const sectionPath = section =>
  section === 'all' ? '/integrations' : `/integrations/${section}`;

/**
 * The dashboard path of one integration's own page.
 *
 * @param {{ group: string, ref: string }} item - Its group, and its id there
 * @returns {string} Such as `/integrations/chat/team`
 */
export const integrationPath = ({ group, ref }) =>
  `${sectionPath(sectionOf(group))}/${encodeURIComponent(ref)}`;

/**
 * The users of an integration, by kind and name.
 *
 * @param {{ kind: string, name: string }[]} users - The users
 * @returns {string} `project site, runner pool ci`
 */
export const usersText = users =>
  users
    .map(user => `${user.kind.replaceAll('-', ' ')} ${user.name}`)
    .join(', ');

/**
 * Explicit paths win over the saved view. Old inventory links carry filters
 * on the bare Integrations route.
 * @param {string|undefined} section - Path segment
 * @param {string|null} saved - Last view in this browser
 * @param {URLSearchParams} query - Current filters
 * @returns {string} The integration tab ID for the current route and saved view
 */
export function integrationView(section, saved, query) {
  const view = section ?? (query.size ? 'installed' : saved);
  if (view === 'catalogue') {
    return 'marketplace';
  }
  if (view === 'ci') {
    return 'runners';
  }
  return SECTIONS.find(item => item.id === view)?.id ?? 'installed';
}
