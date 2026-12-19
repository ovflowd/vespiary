/**
 * The sections of the Integrations page: `all`, then one per group, each at
 * `#/integrations/<id>`. Runners manages the pools of every kind, the `ci`
 * group's GitHub Actions pools among them. Models, the local model browser,
 * is no group of its own: its runtimes are agent integrations.
 */
export const SECTIONS = [
  { id: 'all', label: 'All', group: null },
  { id: 'agents', label: 'Agents', group: 'agent' },
  { id: 'models', label: 'Models', group: null },
  { id: 'marketplace', label: 'MCP servers & Skills', group: null },
  { id: 'git', label: 'Git', group: 'git' },
  { id: 'files', label: 'File remotes', group: 'file' },
  { id: 'runners', label: 'Runners', group: 'ci' },
  { id: 'chat', label: 'Chat', group: 'chat' },
];

/** What each group is called on the page. */
export const GROUP_TITLES = /** @type {Record<string, string>} */ ({
  agent: 'Agents',
  git: 'Git hosts',
  file: 'File remotes',
  ci: 'CI',
  chat: 'Chat',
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
 * The users of an integration, by kind and name.
 *
 * @param {{ kind: string, name: string }[]} users - The users
 * @returns {string} `project site, runner pool ci`
 */
export const usersText = users =>
  users
    .map(user => `${user.kind.replaceAll('-', ' ')} ${user.name}`)
    .join(', ');
