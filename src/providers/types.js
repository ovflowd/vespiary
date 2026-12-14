/**
 * Shared JSDoc types of the provider adapters (spec §9).
 */

/**
 * @typedef {object} Capabilities
 * @property {boolean} orchestrator   can coordinate: tool calling plus MCP, long-lived (tmux) or headless turns
 * @property {boolean} swarm          can run a coding job unattended
 * @property {boolean} headless       has a non-interactive mode with a JSON event stream
 * @property {boolean} interactive    has a TUI that can live in tmux
 * @property {boolean} hooks          supports a PreToolUse-style command hook (the Vespiary gate)
 * @property {boolean} sandbox        has its own OS-level sandbox
 * @property {boolean} mcp            can call tools of a remote (Streamable HTTP) MCP server
 */

/**
 * @typedef {object} UsageEntry
 * @property {string | null} model
 * @property {number} inputTokens        uncached input
 * @property {number} outputTokens         every generated token, reasoning included
 * @property {number} cacheReadTokens
 * @property {number} cacheWriteTokens
 * @property {number} reasoningTokens      the reasoning part of `outputTokens`
 * @property {number | null} costUsd
 */

/**
 * `partial` usage is per model response (summed, deduplicated by `id`); a `total` replaces all partials, because
 * some CLIs repeat the whole run's spend at the end.
 * @typedef {object} UsageReport
 * @property {'partial' | 'total'} scope
 * @property {string} [id]
 * @property {UsageEntry[]} entries
 */

/**
 * One parsed line of a provider's JSON stream. Any event may also carry the line's usage. `error` means the run
 * failed; `notice` is a warning the CLI printed while the run went on.
 * @typedef {object} ProviderEvent
 * @property {typeof PROVIDER_EVENT_TYPES[number]} type
 * @property {string} [text]
 * @property {string} [name]              tool name
 * @property {unknown} [input]            tool input
 * @property {string} [message]           error or notice text
 * @property {boolean} [isError]          result: the run ended in an error
 * @property {string} [sessionId]
 * @property {string} [model]
 * @property {UsageReport} [usage]
 */

/**
 * @typedef {object} McpTarget
 * @property {string} url                 full MCP endpoint, e.g. http://127.0.0.1:7700/mcp
 * @property {string} token               bearer token (agent or orchestrator role)
 */

/**
 * @typedef {object} AccountCredential
 * @property {string} id
 * @property {'api_key' | 'oauth_token' | 'cli_login'} authKind
 * @property {string | null} secret
 * @property {string} home                per-account config directory (CODEX_HOME, GROK_HOME, CLAUDE_CONFIG_DIR)
 */

/**
 * @typedef {object} DetectResult
 * @property {boolean} installed
 * @property {string} [version]
 * @property {boolean} [authenticated]
 * @property {string} [detail]
 * @property {'cli' | 'opencode'} [via]    grok: which backend `via: auto` resolved to
 */

/**
 * @typedef {object} BuildOptions
 * @property {string} cwd
 * @property {Record<string, any>} settings     this provider's `providers.<id>` settings section
 * @property {Record<string, any>} [allProviders] every `providers.*` section (presets read OpenCode's command)
 * @property {string | null} [model]
 * @property {'rw' | 'ro'} [mode]
 * @property {string} [promptFile]
 * @property {string} [resultFile]
 * @property {string} [initialPrompt]           interactive/headless: text of the first message
 * @property {string} [sessionId]               headless turn: session to resume
 * @property {boolean} [resume]                 interactive: continue the last conversation in `cwd`
 * @property {McpTarget | null} [mcp]
 * @property {string[] | null} [gateCommand]    argv of the PreToolUse gate hook (claude), or null
 * @property {number} [approvalTimeoutSec]      how long the gate may wait for a human approval (hook timeout)
 * @property {string} [filesDir]                where config files for this run go (job dir, orchestrator dir)
 * @property {string[]} [writableRoots]         extra writable directories (shared git dir, scratch)
 * @property {AccountCredential | null} [account]
 * @property {DetectResult | null} [detected]
 */

/**
 * @typedef {object} FileToWrite
 * @property {string} path
 * @property {string} content
 * @property {number} mode
 * @property {boolean} [onlyIfMissing]    leave an existing file alone (shared per-account config)
 */

/**
 * @typedef {object} Invocation
 * @property {string} command
 * @property {string[]} args
 * @property {Record<string, string>} env     provider-specific variables only; the caller adds the base env
 * @property {'prompt' | 'ignore'} stdin      feed `promptFile` on stdin, or nothing
 * @property {FileToWrite[]} files            to write (atomically) before launching
 * @property {string} parser                 adapter id whose `parseOutputLine` reads the stream
 */

/**
 * @typedef {object} RoleQuery
 * @property {'orchestrator' | 'swarm' | 'review'} role
 * @property {string | null} [model]
 * @property {Record<string, any>} settings
 * @property {'tmux' | 'headless'} [mode]
 * @property {'rw' | 'ro'} [jobMode]
 */

/**
 * @typedef {object} ProviderAdapter
 * @property {string} id
 * @property {string} label
 * @property {Capabilities} capabilities    best case; `capabilitiesFor` narrows it for a configuration
 * @property {(settings: Record<string, any>, detected?: DetectResult | null) => Capabilities} capabilitiesFor
 * @property {(query: RoleQuery) => string | null} checkRole   null = fine, else why the role is refused
 * @property {(opts: { command?: string, env?: Record<string, string>, settings?: Record<string, any>,
 *   allProviders?: Record<string, any> }) => Promise<DetectResult>} detect
 * @property {(opts: BuildOptions) => Invocation} buildExec
 * @property {(opts: BuildOptions) => Invocation} buildInteractive
 * @property {(opts: BuildOptions) => Invocation} [buildHeadlessTurn]
 * @property {(line: string) => ProviderEvent | null} parseOutputLine
 * @property {{ busy: RegExp[], ready: RegExp[], dialog: RegExp[] }} paneHints
 * @property {string[]} credentialEnv
 * @property {(authKind: string, secret: string | null, home: string | null, model?: string | null)
 *   => Record<string, string>} credentialEnvFor
 * @property {string} instructionsFile       file name the orchestrator prompt goes into (CLAUDE.md, AGENTS.md)
 * @property {boolean} [sessionUsage]
 *   a resumed headless turn reports the whole session's spend so far, not the turn's own (see `usageSince`)
 * @property {string[]} loginFiles
 *   files in the account home that hold the CLI's login: all an isolated job's own home gets of it, and all it returns
 * @property {{ args: string[], note: string | null } | null} login
 *   how a person signs the CLI in for a `cli_login` account (run with `credentialEnvFor('cli_login', …)` set), or null
 *   when the provider has no CLI login
 */

export const PROVIDER_EVENT_TYPES = /** @type {const} */ ([
  "usage",
  "text",
  "tool",
  "result",
  "error",
  "notice",
  "session",
]);
