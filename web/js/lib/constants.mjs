/** @import { PlatformInfo, ProviderInfo } from '../types.d.ts' */

/** Mirrors of server enums (a test keeps them equal to the server's). */
export const JOB_STATES = [
  'queued',
  'leased',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'parked',
];
/** The states in which a node holds the job. */
export const ACTIVE_STATES = ['leased', 'running'];

/** Vespiary's docs, on GitHub, for links out of the dashboard. */
export const DOCS_URL = 'https://github.com/ovflowd/vespiary/blob/main/docs';
/** Vespiary's releases on GitHub, each at `/tag/v<version>`. */
export const RELEASES_URL = 'https://github.com/ovflowd/vespiary/releases';
export const PERSON_ROLES = ['owner', 'approver', 'member', 'observer'];
export const PERSON_ACTIONS = ['ask', 'request', 'approve', 'queue'];
export const CHAT_KINDS = ['dm', 'group'];
/** What each role may do when a person has no permissions of their own. */
export const ROLE_ACTIONS = /** @type {Record<string, string[]>} */ ({
  owner: PERSON_ACTIONS,
  approver: PERSON_ACTIONS,
  member: ['ask', 'request'],
  observer: ['ask'],
});
export const TOKEN_ROLES = [
  'admin',
  'orchestrator',
  'agent',
  'observer',
  'node',
  'runner',
  'operator',
];
export const AUTH_KINDS = ['api_key', 'oauth_token', 'cli_login'];
export const USAGE_GROUPS = [
  'provider',
  'account',
  'model',
  'job',
  'day',
  'node',
  'role',
];

/** @type {ProviderInfo[]} */
export const PROVIDERS = [
  {
    id: 'claude',
    label: 'Claude Code',
    site: 'https://docs.claude.com/en/docs/claude-code/overview',
    auth: {
      api_key:
        'An Anthropic API key (ANTHROPIC_API_KEY) from console.anthropic.com → API keys.',
      oauth_token:
        'A long-lived token for a Claude subscription (CLAUDE_CODE_OAUTH_TOKEN). Run `claude setup-token` on any machine and paste the result.',
      cli_login:
        'Sign Claude Code in on each node. After you add the account, the dashboard shows the command to run.',
    },
  },
  {
    id: 'codex',
    label: 'OpenAI Codex',
    site: 'https://developers.openai.com/codex/cli',
    auth: {
      api_key:
        'An OpenAI API key (OPENAI_API_KEY) from platform.openai.com → API keys.',
      cli_login:
        'A ChatGPT login on each node. After you add the account, the dashboard shows the `codex login` command to run.',
    },
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    site: 'https://opencode.ai/docs/',
    auth: {
      api_key:
        'An API key for the model provider OpenCode should use, like OPENROUTER_API_KEY or ANTHROPIC_API_KEY.',
      cli_login:
        'Use the credentials stored by `opencode auth login` on each node.',
    },
  },
  {
    id: 'grok',
    label: 'Grok (xAI)',
    site: 'https://docs.x.ai/',
    auth: {
      api_key: 'An xAI API key (XAI_API_KEY) from console.x.ai.',
      cli_login:
        'An xAI Grok CLI login on each node. After you add the account, the dashboard shows the command to run.',
    },
  },
  {
    id: 'copilot',
    label: 'GitHub Copilot',
    site: 'https://docs.github.com/copilot/concepts/agents/about-copilot-cli',
    auth: {
      api_key:
        'A fine-grained GitHub token (COPILOT_GITHUB_TOKEN) with the "Copilot Requests" permission, from github.com → Settings → Developer settings.',
      cli_login:
        'A GitHub login with Copilot on each node. After you add the account, sign in from the dashboard with a device code.',
    },
  },
  {
    id: 'perplexity',
    label: 'Perplexity',
    site: 'https://docs.perplexity.ai/',
    auth: {
      api_key:
        'A Perplexity API key (PERPLEXITY_API_KEY) from perplexity.ai → Settings → API.',
    },
  },
  {
    id: 'ollama',
    label: 'Ollama (local)',
    site: 'https://docs.ollama.com/',
    auth: {},
  },
  {
    id: 'mlx',
    label: 'MLX (local)',
    site: 'https://github.com/ml-explore/mlx-lm',
    auth: {},
  },
];

/**
 * Providers that take accounts: a local model runs on the node itself and
 * needs none.
 */
export const ACCOUNT_PROVIDERS = PROVIDERS.filter(
  provider => Object.keys(provider.auth).length > 0
);

/**
 * Agent CLIs `vespiary install agents` can install (AGENT_NAMES in
 * src/cli/installers.mjs; a test checks).
 */
export const INSTALLABLE_AGENTS = [
  'claude',
  'codex',
  'opencode',
  'grok',
  'copilot',
];

/** How each credential kind reads in the dashboard. */
export const AUTH_KIND_LABELS = /** @type {Record<string, string>} */ ({
  api_key: 'API key',
  oauth_token: 'OAuth token',
  cli_login: 'CLI login on the node',
});

/** @type {PlatformInfo[]} */
export const PLATFORMS = [
  {
    id: 'whatsapp',
    label: 'WhatsApp',
    groupHint: 'a WhatsApp group JID such as 120363000000000000@g.us',
    pairs: true,
    secrets: [],
    steps: [
      'Use a dedicated phone number for Vespiary if you can. It links as a WhatsApp companion device, like WhatsApp Web.',
      'Save the channel, then press Pair to show a QR code.',
      'On the phone, open WhatsApp → Settings → Linked devices → Link a device, and scan the code.',
      'Create a group with the people who should talk to Vespiary, add the linked number, then pick that group below.',
    ],
  },
  {
    id: 'telegram',
    label: 'Telegram',
    groupHint: 'a Telegram chat id such as -1001234567890',
    pairs: false,
    secrets: [
      { key: 'botToken', label: 'Bot token', placeholder: '123456789:AA…' },
    ],
    steps: [
      'Open a chat with @BotFather in Telegram and send /newbot, then choose a name and a username ending in “bot”.',
      'Copy the token BotFather sends and paste it below.',
      'Optional, for groups: send /setprivacy to @BotFather, pick the bot and choose Disable so it can read group messages.',
      'Add the bot to your group, save the channel, then pick the group from the list.',
    ],
  },
  {
    id: 'discord',
    label: 'Discord',
    groupHint: 'a Discord channel id (a long number)',
    pairs: false,
    secrets: [{ key: 'botToken', label: 'Bot token', placeholder: 'MTA…' }],
    steps: [
      'Open discord.com/developers/applications → New Application, then Bot → Reset Token and copy the token.',
      'Under Bot → Privileged Gateway Intents, enable Message Content Intent (and Server Members Intent for mentions).',
      'Under OAuth2 → URL Generator, tick bot with Send Messages, Read Message History, Add Reactions and Attach Files. Open the URL to invite the bot to your server.',
      'Paste the token below, save, then pick the channel Vespiary should use.',
    ],
  },
  {
    id: 'slack',
    label: 'Slack',
    groupHint: 'a Slack channel id such as C0123456789',
    pairs: false,
    secrets: [
      { key: 'botToken', label: 'Bot token', placeholder: 'xoxb-…' },
      { key: 'appToken', label: 'App-level token', placeholder: 'xapp-…' },
    ],
    steps: [
      'Create an app at api.slack.com/apps → From scratch, in your workspace.',
      'Enable Socket Mode (no public URL needed) and create an app-level token with connections:write. That is the xapp- token.',
      'Under OAuth & Permissions add bot scopes chat:write, channels:history, groups:history, im:history, im:write, reactions:read, reactions:write, files:read and users:read. Under Event Subscriptions, subscribe to message.channels, message.groups, message.im and reaction_added.',
      'Install the app to the workspace, copy the Bot User OAuth token (xoxb-), invite the bot to your channel, then pick it below.',
    ],
  },
];

/**
 * Kept equal to EVENT_TYPES in src/core/events.mjs (a test checks): EventSource
 * only delivers named events.
 */
export const EVENT_TYPES = [
  'job.queued',
  'job.leased',
  'job.started',
  'job.progress',
  'job.succeeded',
  'job.failed',
  'job.requeued',
  'job.parked',
  'job.cancelled',
  'job.moved',
  'job.updated',
  'queue.cleared',
  'request.posted',
  'request.replied',
  'request.closed',
  'request.reopened',
  'approval.requested',
  'approval.decided',
  'approval.expired',
  'board.updated',
  'orchestrator.state',
  'orchestrator.nudged',
  'orchestrator.restarted',
  'orchestrator.handoff',
  'node.joined',
  'node.left',
  'node.draining',
  'node.capabilities',
  'node.tunnel',
  'leader.changed',
  'runner.updated',
  'runner.message',
  'git.updated',
  'source.updated',
  'settings.changed',
  'messaging.status',
  'messaging.inbound',
  'messaging.notify',
  'janitor.pass',
  'daemon.log',
  'alert',
];

/** Job states after which a job no longer changes on its own. */
export const FINISHED_STATES = ['succeeded', 'failed', 'cancelled', 'parked'];

/**
 * Job states that leave a job's attempts as they are: no attempt is under way
 * or about to start, so `attempts` counts every failed one.
 */
export const STOPPED_STATES = ['failed', 'cancelled', 'parked'];

/** Live events after which the cluster view is reloaded. */
export const CLUSTER_EVENTS = ['node.*', 'leader.changed', 'job.*'];

/** Live events after which GET /status is fetched again. */
export const STATUS_EVENTS = [
  'job.*',
  'queue.*',
  'request.*',
  'approval.*',
  'orchestrator.*',
  'node.*',
  'leader.changed',
  // The usage-limit pause starts and ends with an alert.
  'alert',
];

/**
 * Approval kinds only Vespiary itself files, so their summary is always its
 * own wording of the action, never a caller's.
 */
export const SYSTEM_APPROVAL_KINDS = [
  'queue.clear',
  'runner.job',
  'node.files.fetch',
  'node.files.put',
  'source.write',
  'mcp.confirm',
  'updates.system',
];

/** The states an approval ends in, for the history's filter. */
export const DECIDED_APPROVAL_STATES = [
  'approved',
  'denied',
  'expired',
  'cancelled',
];

/** A deadline closer than this shows as soon. */
export const DEADLINE_SOON_MS = 60 * 60 * 1000;

/** A deadline closer than this shows as urgent. */
export const DEADLINE_URGENT_MS = 15 * 60 * 1000;

/**
 * How often a deadline re-renders: a pending approval's buttons go once it
 * runs out, at most this long after.
 */
export const DEADLINE_TICK_MS = 10_000;

/**
 * Below this a deadline is counted in hours, never as "tomorrow" for a time
 * later today.
 */
export const DEADLINE_HOURS_MS = 48 * 60 * 60 * 1000;

/**
 * The most approvals one list call returns. The pending list asks for this
 * many: the API lists newest first and stops at 100 by default, which would
 * leave out the soonest to expire.
 */
export const APPROVALS_MAX = 1000;

/** Prefix of every path the dashboard calls. */
export const API_BASE = '/api/v1';

/** How many `alert` events the dashboard keeps. */
export const ALERTS_KEPT = 20;

/** Pause before reopening the event stream after the browser gave up on it. */
export const LIVE_RETRY_MS = 5000;

/** Debounce of reloads triggered by live events. */
export const LIVE_RELOAD_DEBOUNCE_MS = 300;

/** Quiet time after typing in a search before it asks the server. */
export const SEARCH_DEBOUNCE_MS = 250;

/** Debounce of GET /status after live events. */
export const STATUS_DEBOUNCE_MS = 400;

/** GET /status is also polled this often while the page is visible. */
export const STATUS_POLL_MS = 30_000;

/** How often relative times ("3 min ago") are re-rendered. */
export const TICK_MS = 30_000;

/** Toasts kept on screen at once (the newest ones). */
export const TOASTS_KEPT = 5;

/** How long an info or ok toast stays. */
export const TOAST_MS = 5000;

/** How long an error toast stays. */
export const TOAST_ERROR_MS = 10_000;

/** How long a copy button says "Copied". */
export const COPIED_MS = 2000;

/** localStorage key of the colour theme. */
export const THEME_KEY = 'vespiary.theme';

/** Colour themes, in the order the theme button cycles through them. */
export const THEMES = /** @type {const} */ (['system', 'light', 'dark']);

/** Most characters of a followed log kept in memory. */
export const MAX_LOG_CHARS = 400_000;

/** Pause between polls of a WhatsApp pairing QR code. */
export const PAIRING_POLL_MS = 3000;

export const SECOND_MS = 1000;
export const MINUTE_S = 60;
export const HOUR_S = 3600;
export const DAY_S = 86_400;

/**
 * Upper bounds in seconds, exclusive, after which `ago` moves to the next unit.
 */
export const AGO_LIMITS = Object.freeze({
  seconds: 45,
  minutes: 2700,
  hours: 64_800,
});

/** The longest text `truncate` keeps by default. */
export const DEFAULT_TRUNCATE = 120;

/** How often the sign-in dialog asks how a sign-in is going. */
export const LOGIN_POLL_MS = 1000;

/** Providers whose OAuth token accounts can mint a token through a sign-in. */
export const TOKEN_SIGN_IN_PROVIDERS = ['claude'];
