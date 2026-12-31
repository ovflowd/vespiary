/** @import { Tag } from './types.d.ts' */

/** Where the REST API is mounted. */
export const V1 = '/api/v1';

/** Where the daemon serves the API reference and its OpenAPI document. */
export const REFERENCE_PATH = '/api/docs';

/** The OpenAPI document's path. */
export const DOCUMENT_PATH = `${REFERENCE_PATH}/openapi.json`;

/** The pinned Redoc build that renders the reference, under `web/`. */
export const REDOC_FILE = 'vendor/redoc/redoc.standalone.js';

/** Where the daemon serves it. */
export const REDOC_PATH = `${REFERENCE_PATH}/redoc.standalone.js`;

/** The reference's sections, in the order the sidebar shows them. */
/** @type {Tag[]} */
export const TAGS = [
  {
    name: 'Status',
    description:
      'The instance at a glance, the orchestrator board, usage, the audit log and backups.',
  },
  {
    name: 'Events',
    description:
      'Every state change, as a server-sent event stream that replays from an id.',
  },
  {
    name: 'Queue',
    description:
      'The queue in the order it runs, and the controls that queue, move, park and cancel jobs.',
  },
  {
    name: 'Jobs',
    description:
      'Jobs in every state: details, output and logs, results, usage, samples, and deleting finished ones.',
  },
  {
    name: 'Tasks',
    description:
      'Work somebody wrote down: a list per project, in order, that a person starts one task at a time.',
  },
  {
    name: 'Requests',
    description:
      'Requests for the orchestrator, from people, agents and remote runners, with their replies.',
  },
  {
    name: 'Approvals',
    description:
      'Decisions people take for agents and the orchestrator: asked for here, decided by an admin.',
  },
  {
    name: 'Settings',
    description:
      'The settings a running node keeps in its store, section by section, with versions for safe updates.',
  },
  {
    name: 'Secrets',
    description:
      'Encrypted values other settings refer to as `secret:<id>`. Values go in, never out.',
  },
  {
    name: 'Providers',
    description:
      'The agent CLIs on a node, the accounts they run with, and guided sign-ins.',
  },
  {
    name: 'Projects',
    description:
      'The repositories and folders jobs run in, imports from Git accounts, and the snapshots of file projects.',
  },
  {
    name: 'File remotes',
    description:
      'SFTP, SCP and Samba servers that file projects come from, their pinned host keys, and the approved writes back to them.',
  },
  {
    name: 'People',
    description:
      'Who Vespiary knows: groups, roles, permissions and chat identities.',
  },
  {
    name: 'Tokens',
    description:
      'API tokens. One acts as its person, with what its list allows; older ones and those of machines have a role instead.',
  },
  {
    name: 'Orchestrators',
    description:
      'The orchestrator agents: their state, tmux panes and sessions, and the list of them.',
  },
  {
    name: 'Chat',
    description:
      'Chat channels on Telegram, Discord, Slack and WhatsApp: setup, pairing, messages and the daily brief.',
  },
  {
    name: 'Integrations',
    description:
      "Everything Vespiary connects to, in one list: provider accounts, Git accounts, file remotes, runner pools and chat channels. Adding, changing and signing in stay on each group's own routes.",
  },
  {
    name: 'Git',
    description:
      'Git accounts, commit profiles and signing keys, per-project mappings, and signing for jobs.',
  },
  {
    name: 'Nodes',
    description:
      'The machines of a cluster, their health and capabilities, and the executor and janitor of the node that answers.',
  },
  {
    name: 'Files',
    description:
      'Files on nodes that share them, fetched and dropped through the primary.',
  },
  {
    name: 'Cluster',
    description:
      'The protocol satellites speak to the primary, and the state of the cluster.',
  },
  {
    name: 'Runners',
    description:
      'Remote runner pools: Claude Code and Codex sessions, and GitHub Actions runners.',
  },
  {
    name: 'Updates',
    description:
      'Agent CLI, system and Vespiary versions per node, and agent CLI updates.',
  },
  {
    name: 'Security',
    description: 'The confirmation gate, its audit log and the commit signer.',
  },
  {
    name: 'Sign-in',
    description:
      'Passkey sign-in, the setup code, invites, passkeys and web sessions.',
  },
  {
    name: 'Health',
    description: 'Liveness, readiness and Prometheus metrics.',
  },
  {
    name: 'MCP',
    description:
      "The MCP server Vespiary's agents and people's own MCP clients use, and the clients signed in to it with OAuth. Its tools are listed in the MCP guide.",
  },
  {
    name: 'OAuth',
    description:
      'The OAuth 2.1 authorization server MCP clients sign in through: metadata, registration, the consent page, tokens and revocation. Only approving on the consent page needs a sign-in, a passkey session; the other endpoints answer browser-based clients from any origin.',
  },
];

/** Groups of tags for the reference's sidebar (`x-tagGroups`). */
export const TAG_GROUPS = [
  {
    name: 'Work',
    tags: [
      'Status',
      'Events',
      'Queue',
      'Jobs',
      'Tasks',
      'Requests',
      'Approvals',
    ],
  },
  {
    name: 'Configuration',
    tags: [
      'Settings',
      'Secrets',
      'Providers',
      'Projects',
      'File remotes',
      'People',
      'Tokens',
      'Orchestrators',
      'Chat',
      'Integrations',
      'Git',
    ],
  },
  { name: 'Fleet', tags: ['Nodes', 'Files', 'Cluster', 'Runners', 'Updates'] },
  { name: 'Access', tags: ['Security', 'Sign-in'] },
  { name: 'Operations', tags: ['Health', 'MCP', 'OAuth'] },
];

/** The media type of each kind of answer. */
export const MEDIA_TYPES = /** @type {const} */ ({
  json: 'application/json',
  form: 'application/x-www-form-urlencoded',
  sse: 'text/event-stream',
  text: 'text/plain',
  markdown: 'text/markdown',
  binary: 'application/octet-stream',
  html: 'text/html',
  prometheus: 'text/plain; version=0.0.4',
});

/** Named segments in Fastify route paths. */
export const FASTIFY_PATH_PARAM = /:(\w+)/g;
