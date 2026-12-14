/** Mirrors of server enums (a test keeps them equal to the server's). */

export const JOB_STATES = ["queued", "leased", "running", "succeeded", "failed", "cancelled", "parked"];
/** The states in which a node holds the job. */
export const ACTIVE_STATES = ["leased", "running"];
export const PERSON_ROLES = ["owner", "approver", "member", "observer"];
export const TOKEN_ROLES = ["admin", "orchestrator", "agent", "observer", "node"];
export const AUTH_KINDS = ["api_key", "oauth_token", "cli_login"];
export const USAGE_GROUPS = ["provider", "account", "model", "job", "day", "node", "role"];

/**
 * @typedef {object} ProviderInfo
 * @property {string} id
 * @property {string} label
 * @property {string} site
 * @property {Partial<Record<'api_key' | 'oauth_token' | 'cli_login', string>>} auth  how to get each kind of credential
 */

/** @type {ProviderInfo[]} */
export const PROVIDERS = [
  {
    id: "claude",
    label: "Claude Code",
    site: "https://docs.claude.com/en/docs/claude-code/overview",
    auth: {
      api_key: "An Anthropic API key (ANTHROPIC_API_KEY) from console.anthropic.com → API keys.",
      oauth_token:
        "A long-lived token for a Claude subscription: run `claude setup-token` on any machine and paste the result (CLAUDE_CODE_OAUTH_TOKEN).",
      cli_login: "Sign Claude Code in on each node: after adding the account, the dashboard shows the command to run.",
    },
  },
  {
    id: "codex",
    label: "OpenAI Codex",
    site: "https://developers.openai.com/codex/cli",
    auth: {
      api_key: "An OpenAI API key (OPENAI_API_KEY) from platform.openai.com → API keys.",
      cli_login:
        "A ChatGPT login on each node: after adding the account, the dashboard shows the `codex login` command to run.",
    },
  },
  {
    id: "opencode",
    label: "OpenCode",
    site: "https://opencode.ai/docs/",
    auth: {
      api_key: "An API key for the model provider OpenCode should use (e.g. OPENROUTER_API_KEY, ANTHROPIC_API_KEY).",
      cli_login: "Use the credentials stored by `opencode auth login` on each node.",
    },
  },
  {
    id: "grok",
    label: "Grok (xAI)",
    site: "https://docs.x.ai/",
    auth: {
      api_key: "An xAI API key (XAI_API_KEY) from console.x.ai.",
      cli_login:
        "A login of xAI's Grok CLI on each node: after adding the account, the dashboard shows the command to run.",
    },
  },
  {
    id: "perplexity",
    label: "Perplexity",
    site: "https://docs.perplexity.ai/",
    auth: { api_key: "A Perplexity API key (PERPLEXITY_API_KEY) from perplexity.ai → Settings → API." },
  },
];

/** Agent CLIs `vespiary install agents` can install (AGENT_NAMES in src/cli/installers.js; a test checks). */
export const INSTALLABLE_AGENTS = ["claude", "codex", "opencode", "grok"];

/** @param {string} id */
export const providerLabel = (id) => PROVIDERS.find((provider) => provider.id === id)?.label ?? id;

export const AUTH_KIND_LABELS = /** @type {Record<string, string>} */ ({
  api_key: "API key",
  oauth_token: "OAuth token",
  cli_login: "CLI login on the node",
});

/**
 * @typedef {object} PlatformInfo
 * @property {string} id
 * @property {string} label
 * @property {string} groupHint   what a group id looks like on this platform
 * @property {{ key: string, label: string, placeholder: string }[]} secrets   values stored as encrypted secrets
 * @property {string[]} steps   guided setup, in order
 */

/** @type {PlatformInfo[]} */
export const PLATFORMS = [
  {
    id: "whatsapp",
    label: "WhatsApp",
    groupHint: "a WhatsApp group JID such as 120363000000000000@g.us",
    secrets: [],
    steps: [
      "Use a dedicated phone number for Vespiary if you can: it links as a WhatsApp companion device, like WhatsApp Web.",
      "Save the channel, then press Pair: a QR code appears here.",
      "On the phone, open WhatsApp → Settings → Linked devices → Link a device, and scan the code.",
      "Create a group with the people who should talk to Vespiary, add the linked number, then pick that group below.",
    ],
  },
  {
    id: "telegram",
    label: "Telegram",
    groupHint: "a Telegram chat id such as -1001234567890",
    secrets: [{ key: "botToken", label: "Bot token", placeholder: "123456789:AA…" }],
    steps: [
      "Open a chat with @BotFather in Telegram and send /newbot; choose a name and a username ending in “bot”.",
      "Copy the token BotFather sends and paste it below.",
      "Optional, for groups: send /setprivacy to @BotFather, pick the bot and choose Disable so it can read group messages.",
      "Add the bot to your group, save the channel, then pick the group from the list.",
    ],
  },
  {
    id: "discord",
    label: "Discord",
    groupHint: "a Discord channel id (a long number)",
    secrets: [{ key: "botToken", label: "Bot token", placeholder: "MTA…" }],
    steps: [
      "Open discord.com/developers/applications → New Application, then Bot → Reset Token and copy the token.",
      "Under Bot → Privileged Gateway Intents, enable Message Content Intent (and Server Members Intent for mentions).",
      "Under OAuth2 → URL Generator, tick bot with Send Messages, Read Message History, Add Reactions and Attach Files; open the URL to invite the bot to your server.",
      "Paste the token below, save, then pick the channel Vespiary should use.",
    ],
  },
  {
    id: "slack",
    label: "Slack",
    groupHint: "a Slack channel id such as C0123456789",
    secrets: [
      { key: "botToken", label: "Bot token", placeholder: "xoxb-…" },
      { key: "appToken", label: "App-level token", placeholder: "xapp-…" },
    ],
    steps: [
      "Create an app at api.slack.com/apps → From scratch, in your workspace.",
      "Enable Socket Mode (no public URL needed) and create an app-level token with connections:write: that is the xapp- token.",
      "Under OAuth & Permissions add bot scopes chat:write, channels:history, groups:history, im:history, im:write, reactions:read, reactions:write, files:read, users:read; under Event Subscriptions subscribe to message.channels, message.groups, message.im and reaction_added.",
      "Install the app to the workspace, copy the Bot User OAuth token (xoxb-), invite the bot to your channel, then pick it below.",
    ],
  },
];

/** @param {string} id */
export const platformLabel = (id) => PLATFORMS.find((platform) => platform.id === id)?.label ?? id;

/** Settings values that hold a stored secret come back as `secret:<id>` references, never plaintext. */
export const isSecretRef = (/** @type {unknown} */ value) => typeof value === "string" && value.startsWith("secret:");
