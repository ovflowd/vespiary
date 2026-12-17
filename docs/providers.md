# Providers

A provider is an agent CLI that Vespiary runs. Any of them can be the swarm, and most can be the
orchestrator. Vespiary never calls model APIs itself: it runs the vendor's own CLI, so you get the
CLI's tools, sandbox and session handling, and the vendor's terms apply.

| Provider     | CLI                                                               | Orchestrator          | Swarm | Gate | Sandbox          | Accounts                               |
| ------------ | ----------------------------------------------------------------- | --------------------- | ----- | ---- | ---------------- | -------------------------------------- |
| `claude`     | Claude Code (`@anthropic-ai/claude-code`)                         | yes                   | yes   | yes  | permission modes | API key, OAuth token, login            |
| `codex`      | Codex (`@openai/codex`)                                           | yes                   | yes   | no   | yes              | API key, login                         |
| `opencode`   | OpenCode (`@opencode/cli`, or v1 `opencode-ai`)                   | yes                   | yes   | no   | no               | API key of the model's provider, login |
| `grok`       | Grok Build (`@xai-official/grok`), or OpenCode with `xai/` models | yes                   | yes   | no   | permission modes | API key, login                         |
| `perplexity` | OpenCode with Perplexity models                                   | Agent API models only | yes   | no   | no               | API key                                |

**Gate** is the [confirmation gate](security.md#the-confirmation-gate), a Claude Code hook. Other
providers don't have it: only their sandbox and their own approval prompts stand between an agent
and a destructive command.

Pick a provider per role, and a model with `provider:model`:

```sh
vespiary orchestrator use claude
vespiary swarm use codex
vespiary config set swarm.review.provider claude   # another vendor's review catches other mistakes
vespiary queue add -p web --provider opencode:anthropic/claude-sonnet-5 "..."   # one job
```

`provider:model` works in `orchestrator use`, `swarm use` and `--provider`.

## Accounts

An account is one credential for one provider, and a provider can have several. Each job takes the
enabled account with the highest `weight`, among equals the one with the most
[usage left](#usage-windows), then the least recently used. An account sits out for 15 minutes after
a job hits its rate limit (the job fails as retryable), or after a failed `accounts test`, and until
the reset after a usage limit. `vespiary usage --by account` shows tokens and costs per account.

```sh
vespiary accounts add claude --label team --api-key -
vespiary accounts add claude --label me --oauth-token -     # from `claude setup-token`
vespiary accounts add codex --label me --cli-login
vespiary accounts test <id>
```

- **API key:** stored encrypted and passed in the CLI's environment variable, never written to disk.
  `accounts test` checks it against the vendor's model list, which costs no tokens. OpenCode keys
  are checked only when a job runs, since the vendor depends on the model.
- **OAuth token** (Claude Code): a Claude subscription token from `claude setup-token`, passed as
  `CLAUDE_CODE_OAUTH_TOKEN`.
- **CLI login:** the CLI's own login, in a folder per account (`$VESPIARY_HOME/accounts/<id>`)
  passed as `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or `GROK_HOME`. Two subscriptions never share state,
  and the login in your own home is never touched.
- **Logging in:** `accounts add --cli-login` and `vespiary accounts login <id>` print the command,
  such as `CODEX_HOME=$VESPIARY_HOME/accounts/<id> codex login` (the dashboard shows it under "Login
  command"). Run it as the daemon's user on each node that runs jobs, then `accounts test` it.
- **Login status:** `vespiary providers`, the dashboard's Agent CLIs card and `vespiary doctor`
  count a provider as logged in when the CLI's default home or any enabled account works on that
  node: an API key or token account counts as is, a login account when its home on that node is
  signed in. They name the account and the node. A node that runs no jobs (capacity 0), such as a
  primary whose jobs run on satellites, doesn't need logins for providers it doesn't run as
  orchestrator (a satellite never runs it), and shows them as not needed instead of as a warning.
  Results are cached for 10 minutes; `accounts test` or `--refresh` looks again. Since a refresh
  runs the CLI in every login account's home, a refresh by a non-admin reuses a result less than 30
  seconds old.

OpenCode keeps one login per user, shared by all its login accounts. It doesn't report whether it is
logged in, so `accounts test` only checks that it is installed.

### Usage windows

A subscription login (Claude Pro or Max, ChatGPT Plus or Pro) has a rolling 5-hour window and a
weekly limit. Vespiary records how full each is and when it resets, per account, from what the CLIs
already report while a job or the orchestrator runs. It never asks the provider: an account that
has not run since shows the last value with its time ("as of"), and API key accounts, which have no
such windows, show none.

| CLI         | Where the windows come from                                                                                                                                                                                                                                      |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | Jobs and headless turns: the `rate_limit_event` lines of `--output-format stream-json` (the Agent SDK's `SDKRateLimitInfo`: `rateLimitType`, `utilization`, `resetsAt`). The orchestrator's TUI: the `rate_limits` its status line command is given (see below). |
| Codex       | The `rate_limits` of the last `token_count` event in its session logs (`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl`), read after each job and headless turn and once a minute for the orchestrator's TUI. `codex exec --json` does not print them.          |

Runs without an account (the CLI's own login on the node) are recorded per provider, as "node
login". Scheduling uses the windows: among accounts of the same weight, the fullest window of each is
compared in steps of 20 points, so one with clearly more room goes first, and an account whose
5-hour or weekly window was last seen at 100% is skipped until that window resets (or used anyway
when no other account is free). Claude's per-model weekly windows (Opus, Sonnet) are shown but never
take the whole account out. `vespiary usage limits`, `vespiary accounts ls`,
`GET /api/v1/usage/limits` and the dashboard's Accounts, Usage and Overview pages show them.

What the CLIs report is only partly trusted: agents can write the files it is read from, and a
node's clock can run ahead. The daemon never records a window as seen later than its own clock, nor
as resetting more than its length (at most 8 days) after it was seen, so a forged report can't hold
an account out for longer than that.

Limits of these sources:

- A Claude Code `rate_limit_event` describes only the window that limits the account now, so each
  job updates one window and an account may show only its 5-hour or only its weekly window. A report
  without a percentage keeps the last known one. When overage (paid extra usage) is allowed, a
  refused window is not counted as full, but a utilization above 100% still is.
- The Codex session log format (`rate_limits.primary` and `secondary` with `used_percent`,
  `window_minutes`, `resets_at` or `resets_in_seconds`) follows the codex-rs source. It has not been
  checked against a real Codex CLI: Codex is tested here only with synthetic logs.

For the orchestrator's Claude Code TUI, Vespiary's `--settings` file sets a `statusLine` command
(`node <vespiary>/src/providers/claude/status-line-entry.mjs --out
<orchestrator>/.vespiary/status-line.json`), a small script that skips loading the CLI. It shows the
two windows in the pane and saves them for the daemon, and replaces any status line of your own in
that session only. Claude Code runs no status line when `disableAllHooks` is `true` in your own
settings and the gate is off (with the gate on, Vespiary pins it to `false`); the windows then come
only from jobs and headless turns. The file is deleted before each new session, so a session never
reads the last one's windows.

## Claude Code

```sh
vespiary install agents claude
```

Jobs run `claude -p`, and the orchestrator runs `claude` in tmux. Both get Vespiary's MCP server and
the gate, which also allows the Vespiary MCP tools (`mcp__vespiary__*`) in every permission mode.
Read-write jobs use `providers.claude.permissionMode` (default `auto`, Claude Code's
classifier-based mode), and read-only jobs use `plan`. Instructions go in `CLAUDE.md`.

A job's checkout cannot configure Claude Code, since `claude -p` would apply it without asking. Jobs
run with `--setting-sources user` and `--strict-mcp-config`, so the repository's
`.claude/settings.json`, `settings.local.json` (hooks, permissions, env) and `.mcp.json` servers are
not loaded. Its `CLAUDE.md` (or `.claude/CLAUDE.md`) is still passed in, but nested `CLAUDE.md`
files and `@` imports are not followed.

For a login account, `accounts login` prints `claude auth login`, and `accounts test` runs
`claude auth status`. With an API key account, the tmux orchestrator shows Claude Code's "use this
API key?" prompt the first time it sees the key. Vespiary doesn't answer it, but sends an alert.

## Codex

```sh
vespiary install agents codex
```

Jobs run `codex exec`, and the orchestrator runs `codex` in tmux. Instructions go in `AGENTS.md`.
Read-write jobs use `providers.codex.sandbox` (default `workspace-write`, with network unless
`providers.codex.networkAccess` is off), and read-only jobs use `read-only`. The sandbox keeps
`.git` read-only, and for a worktree also the git directory its `.git` file points to, so Codex
agents cannot commit: their prompt tells them to leave changes uncommitted, and Vespiary commits
(and pushes, when it pushes the branch) when the job ends. Only `danger-full-access` lets them
commit themselves.

- An **API key** is passed as `CODEX_API_KEY`, which only `codex exec` reads. It works for jobs and
  the headless orchestrator (`vespiary orchestrator use codex --mode headless`), but Vespiary
  refuses to start the tmux orchestrator with one.
- A **ChatGPT login** account works for both. Log it in with the command
  `vespiary accounts login <id>` prints (`codex login` in the account's `CODEX_HOME`), adding
  `--device-auth` on a machine without a browser.

Codex's sandbox uses Linux user namespaces (bubblewrap and seccomp), which many container runtimes
block in unprivileged containers by default. If jobs fail with sandbox errors there, run the
container with a seccomp profile that allows user namespaces, or set `providers.codex.sandbox` to
`danger-full-access` and let the container be the boundary.

## OpenCode

```sh
vespiary install agents opencode
```

Jobs run `opencode run`, with Vespiary's MCP server in an inline config. OpenCode 2 runs with
`--standalone`, the orchestrator too, so each run gets its own environment and no shared background
service. Models are written as in OpenCode: `anthropic/claude-sonnet-5`, `openai/gpt-5.5`,
`openrouter/...`, a local `ollama/...`.

An API key account passes the key in the model's provider variable (`ANTHROPIC_API_KEY`,
`OPENAI_API_KEY`, `OPENROUTER_API_KEY`...; `vespiary providers show opencode` lists them). Vespiary
refuses a run with no model, or with a provider it doesn't know, instead of starting it without the
key. For other providers, use a login account (`opencode auth login`).

## Grok

```sh
vespiary install agents grok
vespiary config set providers.grok.via cli
```

`providers.grok.via` picks how Grok runs:

- `cli`: xAI's Grok Build, with Vespiary's MCP server in the account's `GROK_HOME`.
- `opencode`: OpenCode. It needs a model in `providers.grok.model` (for example `grok-4.7`), sent
  as `xai/<model>`.
- `auto` (default): Grok Build when it is installed, OpenCode otherwise.

Accounts take an xAI API key (`XAI_API_KEY`) or the CLI's login. Grok Build reads MCP servers only
from its config file, so the orchestrator needs an account, and a job without one runs on your own
login without Vespiary's MCP tools.

With Grok Build, only the orchestrator runs with `--trust`, so only it reads `AGENTS.md`. In a job,
trust would also load the checkout's own MCP servers, hooks and permission rules, so Grok Build jobs
ignore a repository's `AGENTS.md`.

## Perplexity

Perplexity runs through OpenCode, so install OpenCode. What a job can do depends on the model,
because Perplexity has two APIs:

- **Sonar** models (`sonar`, `sonar-pro`, `sonar-reasoning-pro`, `sonar-deep-research`; the default
  is `sonar-pro`) answer from web search and **cannot call tools**: no file edits, commands or MCP
  tools, so no orchestrating or reviewing either. Use them for read-only research jobs
  (`--mode ro`), such as "find out what changed in library X between versions 4 and 5".
- **Agent API** models (`perplexity-agent/<vendor>/<model>`) can call tools, so they can do
  read-write jobs, reviews and the orchestrator role. Examples are `anthropic/claude-sonnet-5`
  through Perplexity, or Perplexity's own `perplexity/kimi-k3`. Any `<vendor>/<model>` other than
  `perplexity/sonar*` goes to the Agent API.

```sh
vespiary accounts add perplexity --api-key -
vespiary queue add -p web --provider perplexity --mode ro "Summarize the breaking changes in ..."
vespiary config set providers.perplexity.model anthropic/claude-sonnet-5   # Agent API
```

Vespiary refuses a Sonar model for the orchestrator role or a read-write job, instead of letting it
fail later.

## Versions

`vespiary install agents claude` installs the latest release, and `claude@2.1.346` installs that
one. `vespiary doctor` shows what is installed. The container image has no agent CLI unless it is
built with one ([deployment/docker.md](deployment/docker.md#agent-clis)).

Agent CLIs change their flags often, so pin the versions you run in production and upgrade on
purpose. If a new CLI version breaks a run, open an issue.
