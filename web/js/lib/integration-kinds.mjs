/** @import { Tone } from '../types.d.ts' */

/**
 * How the dashboard shows a kind of integration.
 *
 * @typedef {object} KindInfo
 * @property {string} group - `agent`, `git`, `file`, `ci` or `chat`, or
 * `local` for a project's local folder
 * @property {string} label - Its name, as `GET /integrations/kinds` gives it
 * @property {string} description - One line on what it connects
 * @property {string} tag - Its category
 * @property {string} [brand] - Its Simple Icons mark
 * @property {string} [icon] - The dashboard's own icon, for a kind Simple
 * Icons has no mark for that it may use
 */

const AGENT = 'Agent provider';
const LOCAL = 'Local model';

/**
 * Every kind the server offers (a test keeps them equal), in its order, each
 * with an icon of its own. Simple Icons removed OpenAI's and Slack's marks,
 * has none for xAI, MLX, Samba, SFTP or SCP, and lists Git's under CC BY.
 */
export const INTEGRATION_KINDS = /** @type {Record<string, KindInfo>} */ ({
  claude: {
    group: 'agent',
    label: 'Claude Code',
    description: 'Anthropic’s coding agent',
    tag: AGENT,
    brand: 'claude',
  },
  codex: {
    group: 'agent',
    label: 'OpenAI Codex',
    description: 'OpenAI’s coding agent',
    tag: AGENT,
    icon: 'code',
  },
  opencode: {
    group: 'agent',
    label: 'OpenCode',
    description: 'Open source agent for many model providers',
    tag: AGENT,
    brand: 'opencode',
  },
  grok: {
    group: 'agent',
    label: 'Grok',
    description: 'xAI’s coding agent',
    tag: AGENT,
    icon: 'terminal',
  },
  perplexity: {
    group: 'agent',
    label: 'Perplexity',
    description: 'Web research and Agent API models',
    tag: AGENT,
    brand: 'perplexity',
  },
  ollama: {
    group: 'agent',
    label: 'Ollama (local)',
    description: 'Models served on each node',
    tag: LOCAL,
    brand: 'ollama',
  },
  mlx: {
    group: 'agent',
    label: 'MLX (local)',
    description: 'Models on a Mac’s Apple silicon',
    tag: LOCAL,
    icon: 'chip',
  },
  github: {
    group: 'git',
    label: 'GitHub',
    description: 'github.com or GitHub Enterprise',
    tag: 'Git host',
    brand: 'github',
  },
  gitlab: {
    group: 'git',
    label: 'GitLab',
    description: 'gitlab.com or a self-managed GitLab',
    tag: 'Git host',
    brand: 'gitlab',
  },
  gitea: {
    group: 'git',
    label: 'Gitea or Forgejo',
    description: 'A self-hosted Gitea or Forgejo',
    tag: 'Git host',
    brand: 'gitea',
  },
  git: {
    group: 'git',
    label: 'Other git host',
    description: 'Any host over HTTPS or SSH',
    tag: 'Git host',
    icon: 'git',
  },
  sftp: {
    group: 'file',
    label: 'SFTP server',
    description: 'Files over SFTP, host key pinned',
    tag: 'File remote',
    icon: 'hard-drive',
  },
  scp: {
    group: 'file',
    label: 'SCP server',
    description: 'Files over SCP, host key pinned',
    tag: 'File remote',
    icon: 'transfer',
  },
  smb: {
    group: 'file',
    label: 'Samba share',
    description: 'A Windows or Samba file share',
    tag: 'File remote',
    icon: 'network',
  },
  'github-actions': {
    group: 'ci',
    label: 'GitHub Actions runners',
    description: 'Self-hosted runner pools for GitHub',
    tag: 'CI',
    brand: 'githubactions',
  },
  whatsapp: {
    group: 'chat',
    label: 'WhatsApp',
    description: 'A number paired with a QR code',
    tag: 'Chat',
    brand: 'whatsapp',
  },
  telegram: {
    group: 'chat',
    label: 'Telegram',
    description: 'A bot in your Telegram group',
    tag: 'Chat',
    brand: 'telegram',
  },
  discord: {
    group: 'chat',
    label: 'Discord',
    description: 'A bot in your Discord server',
    tag: 'Chat',
    brand: 'discord',
  },
  slack: {
    group: 'chat',
    label: 'Slack',
    description: 'An app in your Slack workspace',
    tag: 'Chat',
    icon: 'messaging',
  },
});

/**
 * Project sources that are no integration, with an icon of their own too: a
 * folder on the node itself.
 */
export const LOCAL_KINDS = /** @type {Record<string, KindInfo>} */ ({
  path: {
    group: 'local',
    label: 'Local folder',
    description: 'A folder on the node',
    tag: 'Local',
    icon: 'folder-open',
  },
});

/** Each group's tag and icon, for a kind the dashboard does not know yet. */
const GROUPS = /** @type {Record<string, { tag: string, icon: string }>} */ ({
  agent: { tag: AGENT, icon: 'terminal' },
  git: { tag: 'Git host', icon: 'git' },
  file: { tag: 'File remote', icon: 'hard-drive' },
  ci: { tag: 'CI', icon: 'runners' },
  chat: { tag: 'Chat', icon: 'messaging' },
});

/** How each status of an integration reads (a test keeps them complete). */
export const INTEGRATION_STATUSES =
  /** @type {Record<string, { label: string, tone: Tone }>} */ ({
    ok: { label: 'Connected', tone: 'ok' },
    failing: { label: 'Error', tone: 'danger' },
    untested: { label: 'Not tested', tone: 'warn' },
    disabled: { label: 'Disabled', tone: 'neutral' },
  });

/**
 * How to show a kind: its own entry, or its group's tag and icon for a kind
 * a newer server added.
 *
 * @param {string} kind - Such as `claude`, `github`, `sftp` or `path`
 * @param {string} [group] - Its group, for a kind not listed above
 * @returns {KindInfo} The kind's label, description, tag and icon
 */
export const kindInfo = (kind, group = '') =>
  INTEGRATION_KINDS[kind] ??
  LOCAL_KINDS[kind] ?? {
    group,
    label: kind,
    description: '',
    tag: GROUPS[group]?.tag ?? group,
    icon: GROUPS[group]?.icon ?? 'integrations',
  };

/**
 * An integration's status as words and a tone.
 *
 * @param {string} status - `ok`, `failing`, `untested` or `disabled`
 * @returns {{ label: string, tone: Tone }} The badge
 */
export const integrationStatus = status =>
  INTEGRATION_STATUSES[status] ?? { label: status, tone: 'neutral' };

/**
 * How many integrations of a kind there are, as a kind's badge says it.
 *
 * @param {number} count - The integrations of that kind
 * @returns {{ label: string, tone: Tone }} The badge
 */
export const connectedStatus = count =>
  count > 0
    ? { label: `${count} connected`, tone: 'ok' }
    : { label: 'Not connected', tone: 'neutral' };
