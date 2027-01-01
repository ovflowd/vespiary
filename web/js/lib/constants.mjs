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

/** The stored prefix of a finished job's report, in UTF-16 code units. */
export const RESULT_SUMMARY_CHARS = 500;

/** Vespiary's docs, on GitHub, for links out of the dashboard. */
export const DOCS_URL = 'https://github.com/ovflowd/vespiary/blob/main/docs';
/** Vespiary's releases on GitHub, each at `/tag/v<version>`. */
export const RELEASES_URL = 'https://github.com/ovflowd/vespiary/releases';
export const PERSON_ROLES = ['owner', 'approver', 'member', 'observer'];
export const PERSON_ACTIONS = ['ask', 'request', 'approve', 'queue'];
export const CHAT_KINDS = ['dm', 'group'];
/** What a box of a token's list allows that its name does not say. */
export const TOKEN_HINTS = /** @type {Record<string, string>} */ ({
  approve:
    'With “Answer jobs”, also landings you may approve, never of work you asked for.',
  owner:
    'Approves landings, except of work you asked for. Not what needs your passkey: access for others, new tokens, Git accounts, standing approvals, and new MCP servers and skills.',
});
/** What each built-in role is for, by its id. */
export const GROUP_HINTS = /** @type {Record<string, string>} */ ({
  owner: 'Everything, including choosing admins and deleting projects.',
  admin: 'Runs a project: its queue, approvals, settings and members.',
  developer: 'Requests work, steers it, and approves and lands it.',
  write: 'Requests work, steers it and changes the queue. Approves nothing.',
  sre: 'Runs machines, runners and queues. Approves and changes no code.',
  triage: 'Asks questions and files requests.',
  read: 'Looks, and asks questions.',
  approver:
    'From before these roles: requests, approves and runs the queue, server actions too.',
});
/** What each role may do when a person has no permissions of their own. */
export const ROLE_ACTIONS = /** @type {Record<string, string[]>} */ ({
  owner: PERSON_ACTIONS,
  approver: PERSON_ACTIONS,
  member: ['ask', 'request'],
  observer: ['ask'],
});
/** What a person's token may be allowed; `owner` is everything one can do. */
export const TOKEN_PERMISSIONS = [
  ...PERSON_ACTIONS,
  'steer',
  'operate',
  'manage',
  'own',
  'owner',
];
export const AUTH_KINDS = ['api_key', 'oauth_token', 'cli_login'];
export const USAGE_GROUPS = [
  'provider',
  'account',
  'model',
  'effort',
  'job',
  'day',
  'fix',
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
        'Your Claude subscription, signed in on the node. Add the account, then Sign in gives you a link to open.',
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
        'Your ChatGPT plan, signed in on the node. Add the account, then Sign in gives you a link and a code.',
    },
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    site: 'https://opencode.ai/docs/',
    auth: {
      api_key:
        'An API key for the model provider OpenCode should use, like OPENROUTER_API_KEY or ANTHROPIC_API_KEY.',
      cli_login: 'Whatever `opencode auth login` saved on the node.',
    },
  },
  {
    id: 'grok',
    label: 'Grok (xAI)',
    site: 'https://docs.x.ai/',
    auth: {
      api_key: 'An xAI API key (XAI_API_KEY) from console.x.ai.',
      cli_login:
        'Your xAI account, signed in on the node. Add the account, then Sign in gives you a link to open.',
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
    createKeyUrl: 'https://console.perplexity.ai/project/keys',
    auth: {
      api_key:
        'Ask a Perplexity API project admin to create a key, or create one in your own project. Jobs use project API credits, billed separately from Perplexity subscriptions.',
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
 * src/providers/installers.mjs; a test checks).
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
  cli_login: 'Sign in on the node',
});

/**
 * When removing a provider account or a chat channel keeps its credential. A
 * key entered later for an account from before 0.3.0-rc.5 stays too.
 */
export const KEPT_CREDENTIAL =
  'unless you added it with `vespiary secrets add` or connected this before 0.3.0-rc.5. Then `vespiary secrets rm` deletes it.';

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
      'Each person opens the bot and presses Start once. Until then, it cannot send them approvals, progress or alerts.',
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
      'Under OAuth & Permissions add bot scopes chat:write, channels:history, groups:history, im:history, im:write, reactions:read, reactions:write, files:read and users:read. Under Event Subscriptions, subscribe to message.channels, message.groups, message.im and reaction_added. Under App Home, turn on the Messages Tab and let users send messages from it.',
      'Install the app to the workspace, copy the Bot User OAuth token (xoxb-), invite the bot to your channel, then pick it below.',
    ],
  },
];

/** EventSource needs each named event from src/core/constants.mjs. */
export const EVENT_TYPES = [
  'job.queued',
  'job.review',
  'job.leased',
  'job.started',
  'job.limits',
  'job.progress',
  'job.succeeded',
  'job.failed',
  'job.requeued',
  'job.parked',
  'job.cancelled',
  'job.moved',
  'job.updated',
  'queue.cleared',
  'merge.updated',
  'request.posted',
  'request.escalated',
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
  'integration.terms',
  'git.updated',
  'ci.updated',
  'source.updated',
  'settings.changed',
  'data.changed',
  'messaging.status',
  'messaging.inbound',
  'messaging.notify',
  'webchat.message',
  'notification.read',
  'janitor.pass',
  'daemon.log',
  'alert',
  'alert.changed',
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
  'changed.account',
  'ci.updated',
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

/** The orchestrator's own choice whose answer is the note. */
export const NOTE_CHOICE = 'Answer in note';

export const DECISION_KIND = 'orchestrator.decision';

/**
 * Approval kinds only Vespiary itself files, so their summary is always its
 * own wording of the action, never a caller's.
 */
export const SYSTEM_APPROVAL_KINDS = [
  'review-cap',
  'approval',
  DECISION_KIND,
  'mcp-server',
  'unsigned-skill',
  'queue.clear',
  'runner.job',
  'node.files.fetch',
  'node.files.put',
  'land',
  'source.write',
  'mcp.confirm',
  'issue.write',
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

/** Prefix of every path the dashboard calls. */
export const API_BASE = '/api/v1';

/** Pause before a lost socket or an ended stream is opened again. */
export const LIVE_RETRY_MS = 5000;

/** An event stream that first opens later than this missed something. */
export const LIVE_LATE_MS = 1000;

/** How long the page's socket may take to open. */
export const LIVE_OPEN_TIMEOUT_MS = 5000;

/**
 * A socket silent for this long is dead. The daemon sends something every 15 s,
 * but a poor link can hold it up.
 */
export const LIVE_SILENCE_MS = 120_000;

/** How often a page looks for that silence. */
export const LIVE_CHECK_MS = 15_000;

/** Debounce of reloads triggered by live events. */
export const LIVE_RELOAD_DEBOUNCE_MS = 300;

/**
 * The longest a reload waits for live events to pause. Not shorter, or a busy
 * stream would keep every open list loading.
 */
export const LIVE_RELOAD_MAX_WAIT_MS = 2000;

/**
 * After a restart of the daemon the pages come back, and reload, spread over
 * this long, so it does not get them all at once.
 */
export const LIVE_REOPEN_SPREAD_MS = 1000;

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

/** How long a toast with an undo stays: long enough to reach it. */
export const TOAST_UNDO_MS = 20_000;

/** How long an error toast stays. */
export const TOAST_ERROR_MS = 10_000;

/** How long a copy button says "Copied". */
export const COPIED_MS = 2000;

/** localStorage key of the colour theme. */
export const THEME_KEY = 'vespiary.theme';

/** Colour themes, in the order the theme button cycles through them. */
export const THEMES = /** @type {const} */ (['system', 'light', 'dark']);

/** Pause between polls of a WhatsApp pairing QR code. */
export const PAIRING_POLL_MS = 3000;

export const SECOND_MS = 1000;
export const MINUTE_S = 60;
export const HOUR_S = 3600;
export const DAY_S = 86_400;

/** Exclusive thresholds in seconds for `ago`. */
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

/** The references a page looks up at once; as many as HTTP/1.1 would send. */
export const REFERENCE_LOOKUPS = 6;
