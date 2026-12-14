# Providers

A provider is an agent CLI Vespiary knows how to run. Any of them can be the swarm, and most can be
the orchestrator. Vespiary does not talk to model APIs itself: it runs the vendor's own CLI, so you
get the CLI's tools, sandbox and session handling, and the vendor's terms apply.

| Provider     | CLI                                                               | Orchestrator          | Swarm | Gate | Sandbox          | Accounts                               |
| ------------ | ----------------------------------------------------------------- | --------------------- | ----- | ---- | ---------------- | -------------------------------------- |
| `claude`     | Claude Code (`@anthropic-ai/claude-code`)                         | yes                   | yes   | yes  | permission modes | API key, OAuth token, login            |
| `codex`      | Codex (`@openai/codex`)                                           | yes                   | yes   | no   | yes              | API key, login                         |
| `opencode`   | OpenCode (`@opencode/cli`, or v1 `opencode-ai`)                   | yes                   | yes   | no   | no               | API key of the model's provider, login |
| `grok`       | Grok Build (`@xai-official/grok`), or OpenCode with `xai/` models | yes                   | yes   | no   | permission modes | API key, login                         |
| `perplexity` | OpenCode with Perplexity models                                   | Agent API models only | yes   | no   | no               | API key                                |

**Gate** is the confirmation gate ([security.md](security.md#the-confirmation-gate)): a Claude Code
hook, so only Claude Code runs have it. For the others, the sandbox and the approvals the agent asks
for itself are what stand between an agent and a destructive command.

Pick providers per role:

```sh
vespiary orchestrator use claude
vespiary swarm use codex
vespiary config set swarm.review.provider claude   # reviews by another vendor catch other mistakes
vespiary queue add -p web --provider opencode:anthropic/claude-sonnet-5 "..."   # one job on another provider and model
```

`provider:model` picks the model too, in `orchestrator use`, `swarm use` and `--provider`.

## Accounts

An account is a credential for one provider. A provider can have several (a team key and a personal
login, two subscriptions): each job takes the enabled account with the highest `weight`, and the
least recently used one among equal weights. An account is skipped for 15 minutes after a job hit
its rate or usage limit, or after a failed `accounts test`.

```sh
vespiary accounts add claude --label team --api-key -
vespiary accounts add claude --label me --oauth-token -     # from `claude setup-token`
vespiary accounts add codex --label me --cli-login
vespiary accounts test <id>
```

Kinds:

- **API key**: stored encrypted, passed to each run in the CLI's environment variable, never written
  to disk. `accounts test` checks it against the vendor's model list, which costs no tokens.
  OpenCode keys are checked only when a job runs, since the vendor depends on the model.
- **OAuth token** (Claude Code): a long-lived token from `claude setup-token`, for a Claude
  subscription. Passed as `CLAUDE_CODE_OAUTH_TOKEN`.
- **CLI login**: the CLI's own login, kept in `$VESPIARY_HOME/accounts/<id>`, passed to the CLI as
  `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or `GROK_HOME`. Each login account has its own folder, so two
  subscriptions never share state and Vespiary never touches the login in your own home.
  `accounts add --cli-login` and `vespiary accounts login <id>` print the command that logs it in
  (for example `CODEX_HOME=$VESPIARY_HOME/accounts/<id> codex login`; the dashboard shows the same
  under "Login command"). Run it as the daemon's user on each node that runs jobs; `accounts test`
  says whether it worked. OpenCode keeps one login per user, shared by every login account, and
  does not report whether it is logged in, so `accounts test` only checks that it is installed.

Job tokens, costs and the account used are recorded per job: `vespiary usage --by account`.

## Claude Code

```sh
vespiary install agents claude
```

Runs `claude -p --output-format stream-json` for jobs and `claude` in tmux for the orchestrator, with
Vespiary's MCP server through `--mcp-config` and the gate through `--settings`, which also allows the
Vespiary MCP tools (`mcp__vespiary__*`) in every permission mode. Read-write jobs use
`providers.claude.permissionMode` (default `auto`, Claude Code's classifier-based mode); read-only
jobs use `plan`. Instructions go in `CLAUDE.md`.

A job's checkout does not configure Claude Code: jobs run with `--setting-sources user` and
`--strict-mcp-config`, so the repository's `.claude/settings.json`, `settings.local.json` (hooks,
permissions, env) and `.mcp.json` servers are not loaded, since `claude -p` would apply them without
asking. The repository's `CLAUDE.md` (or `.claude/CLAUDE.md`) is still passed in, with
`--append-system-prompt-file`; nested `CLAUDE.md` files and `@` imports are not followed.

`vespiary accounts login <id>` prints `claude auth login` for a login account, and `accounts test`
runs `claude auth status` in the account's `CLAUDE_CONFIG_DIR`. With an API key account, the
orchestrator in tmux shows Claude Code's "use this API key?" prompt the first time a key is seen;
Vespiary does not answer it. It sends an alert, as it does for any other dialog.

Subscription accounts (OAuth token or login) are limited by the subscription's usage windows; when
one runs out, the job fails as retryable and the account cools down, so a second account keeps the
queue moving.

## Codex

```sh
vespiary install agents codex
```

Runs `codex exec --json` for jobs and `codex` in tmux for the orchestrator. Read-write jobs use
`providers.codex.sandbox` (default `workspace-write`, with network unless
`providers.codex.networkAccess` is off); read-only jobs use `read-only`. An API key goes in
`CODEX_API_KEY`, which only `codex exec` reads. So an API key account can run jobs and the headless
orchestrator (`vespiary orchestrator use codex --mode headless`), and Vespiary refuses to start the
tmux orchestrator with one. A ChatGPT login goes in the account's `CODEX_HOME` (`codex login`, or
`codex login --device-auth` on a machine without a browser) and works for both. Instructions go in `AGENTS.md`.

Codex's sandbox uses Linux user namespaces (bubblewrap and seccomp). Many container runtimes block
them in unprivileged containers with their default seccomp profile. If jobs fail with sandbox errors
there, run the container with a profile that allows user namespaces, or set `providers.codex.sandbox`
to `danger-full-access` and let the container be the boundary.

## OpenCode

```sh
vespiary install agents opencode
```

Runs `opencode run --format json` with Vespiary's MCP server in an inline config. Models are written
`provider/model`, as OpenCode does (`anthropic/claude-sonnet-5`, `openai/gpt-5.5`,
`openrouter/...`, a local `ollama/...`). An API key account gives the key to the model's provider
variable (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `TOGETHER_API_KEY`...), so it
needs a model whose provider Vespiary knows (`vespiary providers show opencode` lists the variables):
a run with no model, or another provider, is refused instead of starting without the key. Use a login
account (`opencode auth login`) for other providers. OpenCode 2 runs with `--standalone`, the
orchestrator's TUI too, so every run gets its own environment instead of a shared background service.

## Grok

xAI's coding agent CLI, Grok Build, runs headless with `--prompt-file` and streams JSON, with
Vespiary's MCP server in the account's `GROK_HOME`. `providers.grok.via` picks how Grok runs: `cli`
uses Grok Build, `opencode` uses OpenCode, and `auto` (the default) uses Grok Build when it is
installed and OpenCode otherwise. Through OpenCode, Grok needs a model (`providers.grok.model`, for
example `grok-4.7`), which Vespiary sends as `xai/<model>`. Accounts take an xAI API key
(`XAI_API_KEY`) or the CLI's login.

Grok Build reads MCP servers only from its config file, so a Grok Build job without an account runs
on your own login without Vespiary's MCP tools, and the orchestrator needs an account. The
orchestrator runs with `--trust`, so Grok Build loads its `AGENTS.md`. Jobs run without it, because
trust would also load the checkout's own MCP servers, hooks and permission rules. So Grok Build
ignores a repository's `AGENTS.md` in jobs.

```sh
vespiary install agents grok
vespiary config set providers.grok.via cli
```

## Perplexity

Perplexity runs through OpenCode, so install OpenCode. What a Perplexity job can do depends on the
model, because Perplexity has two APIs:

- **Sonar** models (`sonar`, `sonar-pro`, `sonar-reasoning-pro`, `sonar-deep-research`; the default
  is `sonar-pro`) answer from web search and **cannot call tools**. They cannot edit files, run
  commands or call MCP tools. Use them for read-only research jobs (`--mode ro`): "find out what
  changed in library X between versions 4 and 5". They cannot orchestrate or review.
- **Agent API** models (`perplexity-agent/<vendor>/<model>`, for example
  `anthropic/claude-sonnet-5` through Perplexity, or Perplexity's own `perplexity/kimi-k3`) can call
  tools, so they can do read-write jobs, reviews and the orchestrator role. Any `<vendor>/<model>`
  other than `perplexity/sonar*` is sent to the Agent API.

```sh
vespiary accounts add perplexity --api-key -
vespiary queue add -p web --provider perplexity --mode ro "Summarize the breaking changes in ..."
vespiary config set providers.perplexity.model anthropic/claude-sonnet-5   # Agent API
```

Vespiary refuses a Sonar model for the orchestrator role or a read-write job, instead of letting it
fail later.

## Versions

`vespiary install agents claude` installs the latest release; `claude@2.1.346` installs that one
(`vespiary doctor` shows what is installed). The container image has no agent CLI unless it is built
with one ([deployment/docker.md](deployment/docker.md#agent-clis)). Agent CLIs change their flags
often, so pin the versions you run in production and upgrade on purpose. If a new CLI version
breaks a run, open an issue.
