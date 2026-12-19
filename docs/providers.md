# Providers

A provider is an agent CLI that Vespiary runs. Any of them can be the swarm, and most can be the
orchestrator. Vespiary runs jobs through the vendor's own CLI, so you get the
CLI's tools, sandbox and session handling, and the vendor's terms apply.

| Provider     | CLI                                                               | Gate | Sandbox          | Accounts                               |
| ------------ | ----------------------------------------------------------------- | ---- | ---------------- | -------------------------------------- |
| `claude`     | Claude Code (`@anthropic-ai/claude-code`)                         | yes  | permission modes | API key, OAuth token, login            |
| `codex`      | Codex (`@openai/codex`)                                           | no   | yes              | API key, login                         |
| `opencode`   | OpenCode (`@opencode/cli`, or v1 `opencode-ai`)                   | no   | no               | API key of the model's provider, login |
| `grok`       | Grok Build (`@xai-official/grok`), or OpenCode with `xai/` models | no   | permission modes | API key, login                         |
| `copilot`    | GitHub Copilot CLI (`@github/copilot`)                            | no   | no               | GitHub token, login                    |
| `perplexity` | OpenCode with Perplexity models                                   | no   | no               | API key                                |
| `ollama`     | OpenCode with a model in Ollama on the node                       | no   | no               | none                                   |
| `mlx`        | OpenCode with a model in `mlx_lm.server` (Apple silicon)          | no   | no               | none                                   |

**Gate** is the [confirmation gate](security.md#the-confirmation-gate), a Claude Code hook. Other
providers don't have it: only their sandbox and their own approval prompts stand between an agent
and a destructive command.

Read-only jobs on providers without a native sandbox require Bubblewrap on Linux
or sandbox-exec on macOS. Only scratch and the provider account home are writable.
Read-only reviews of a parent Git job require Linux bubblewrap. Run `vespiary doctor`
to check namespace support. Providers run in a writable export of the parent commit.
The checkout and host files outside scratch are mounted read-only. Codex uses
`workspace-write` with scratch as its only extra writable root. Claude receives
`CLAUDE.md` and `.claude/CLAUDE.md` from the export when present. Node logins keep
their existing home on non-isolated nodes. Managed accounts use a private copy of
their login files in scratch. Temporary files and the npm cache stay in scratch.
See [review dependencies](design/project-sources.md) for the opt-in install.

Pick a provider per role, and a model with `provider:model`:

```sh
vespiary orchestrator use claude
vespiary swarm use codex
vespiary config set swarm.review.provider claude   # another vendor's review catches other mistakes
vespiary queue add -p web --provider opencode:anthropic/claude-sonnet-5 "..."   # one job
```

`provider:model` works in `orchestrator use`, `swarm use` and `--provider`.

## Provider conformance

<!-- contract -->

| Provider   | Job | Orchestrator             |
| ---------- | --- | ------------------------ |
| claude     | yes | interactive and headless |
| codex      | yes | interactive and headless |
| opencode   | yes | interactive and headless |
| grok       | yes | interactive and headless |
| copilot    | yes | headless only            |
| perplexity | yes | interactive and headless |
| ollama     | yes | interactive and headless |
| mlx        | yes | interactive and headless |

<!-- end contract -->

The generated table shows the offline contract for each adapter. For this node's configured
models, platform and latest checks, run `vespiary providers ls`. A failing check on this
version overrides the corresponding pass until that check succeeds. Installation and sign-in
have their own columns. Only a **live** pass earns a dated verification badge.

```sh
vespiary providers conform all
vespiary providers conform --role orchestrator copilot
vespiary providers conform --live --role job codex
vespiary providers conform --live --role both ollama
```

The admin command uses the answering daemon. Offline checks use fake CLIs and a private
SQLite store. They exercise job output, read-only and write flags, cancellation, failure
classification, job and orchestrator session continuation, coordinator handoff and six MCP operations. Interactive
checks use a private tmux socket when available and pipes otherwise. CLI permission flags
alone cannot guarantee filesystem isolation, particularly for providers with shell tools.

**Live checks spend account quota and can cost money.** Each provider gets two minutes per
role, three for local models. The job check reads a random Git commit subject in a disposable
repository, then writes a file there. The orchestrator check runs one wake in
`conform-<provider>`, using the current orchestrator's mode for its provider and headless
otherwise. The private server accepts only `list_requests` and `set_status` and checks for
`conformance ok`. The real queue, requests and status board are separate. The private home
and server are removed after the run. The daemon saves results per node, version and role.
A failure exits with status 1 and a troubleshooting hint.

Live checks require a configured account for hosted providers. OpenCode needs an API-key
account because its global login cannot be isolated. All live checks require a working sandbox
(Linux Bubblewrap or macOS sandbox-exec). Nodes using a separate agent user refuse live
checks because their launcher only accepts managed jobs. Use **Run conformance** in
Integrations → Agents for both live checks. To repeat only one role, use the CLI.

### Adding a provider

Implement `ProviderAdapter` in `src/providers/`, register the adapter and its settings,
and supply its fake CLI dialect and permission checks in `src/providers/conformance/`.
Declare unsupported modes in the adapter and return an actionable reason from `checkRole`.
Run `node scripts/provider-matrix.mjs`, format the generated table and proof, and run
`npm test`. The contract tests compare the registry, proof and documentation. Verify the
installed version separately with `vespiary providers conform --live <provider>`.

## Choosing a model

Search **Model** by name or ID. The first option leaves the choice to defaults.
**Other…** accepts a custom ID, including a local tag such as `qwen3:8b`. A star marks a
preferred model. The picker shows context size and effort levels when known.

The catalogue combines built-in and configured names with the Codex login's cached list
and model lists returned for enabled Anthropic, OpenAI, xAI and Perplexity API keys.
Vespiary caches those reports for five minutes. An admin can use **Refresh models** to
check again. Disabled choices explain known account restrictions. An incomplete list
or a failed lookup leaves access uncertain. For Ollama and MLX, select a node to see
its installed models. Without a node the picker lists installations across the cluster.

Claude Code accepts `--effort` with `low`, `medium`, `high`, `xhigh` or `max` on
supported models. Codex accepts `low`, `medium` or `high` through
`-c model_reasoning_effort="high"`. **Provider default** leaves the flag unset when
no preference applies. Other providers have no effort control.

## Accounts

An account is one credential for one provider, and a provider can have several. Each job takes the
enabled account with the highest `weight`, among equals the one with the most
[usage left](#usage-windows), then the least recently used. An account sits out for 15 minutes after
a job hits its rate limit (the job fails as retryable), or after a failed `accounts test`, and until
the reset after a usage limit. `vespiary usage --by account` shows tokens and costs per account.

```sh
vespiary accounts add claude --label team --api-key -
vespiary accounts add claude --label me --oauth-token -     # from `claude setup-token`
vespiary accounts add codex --label me --cli-login --login   # signs it in right away
vespiary accounts login codex/me                            # sign it in again later
vespiary accounts test <id>
```

- **API key:** stored encrypted and passed in the CLI's environment variable, never written to disk.
  `accounts test` checks it against the vendor's model list, which costs no tokens. OpenCode keys
  are checked only when a job runs, since the vendor depends on the model.
- **OAuth token** (Claude Code): a Claude subscription token from `claude setup-token`, passed as
  `CLAUDE_CODE_OAUTH_TOKEN`.
- **CLI login:** the CLI's own login, in a folder per account (`$VESPIARY_HOME/accounts/<id>`)
  passed as `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GROK_HOME` or `COPILOT_HOME`. Two subscriptions never share state,
  and the login in your own home is never touched.
- **Logging in:** `vespiary accounts login <id>` and the dashboard's **Sign in** button run the
  provider's own login on the node for you and show its link and code
  ([Signing in on a headless server](#signing-in-on-a-headless-server)). `accounts login --print`
  still prints the command to run by hand, such as
  `CODEX_HOME=$VESPIARY_HOME/accounts/<id> codex login`.
- **Login status:** `vespiary providers`, the Agent CLIs card (Integrations → Agents) and
  `vespiary doctor` count a provider as logged in when the CLI's default home or any enabled account
  works on that node: an API key or token account counts as is, a login account when its home on
  that node is signed in. They name the account and the node. A node that runs no jobs of a provider
  (capacity 0, such as a primary whose jobs run on satellites, or a Mac, which runs only local
  models' jobs) doesn't need its login unless it runs the provider as orchestrator (a satellite
  never runs it), and shows it as not needed instead of as a warning. Results are cached for 10
  minutes; `accounts test` or `--refresh` looks again. Since a refresh runs the CLI in every login
  account's home, a refresh by a non-admin reuses a result less than 30 seconds old.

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
login". Scheduling uses the windows: among accounts of the same weight, the fullest window of each
is compared in steps of 20 points, so one with clearly more room goes first, and an account whose
5-hour or weekly window was last seen at 100% is skipped until that window resets (or used anyway
when no other account is free). Claude's per-model weekly windows (Opus, Sonnet) are shown but never
take the whole account out. `vespiary usage limits`, `vespiary accounts ls`,
`GET /api/v1/usage/limits` and the dashboard's Integrations (Agents), Usage and Overview pages show
them.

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
that session only. To keep your own status line there, turn it off with
`vespiary config set orchestrator.statusLine false`, which every orchestrator shares (it applies
from each one's next session, or now with `vespiary orchestrator restart` or
`vespiary orchestrators restart <id>`); their windows then come only from jobs and headless turns.
Claude Code also runs no status line when `disableAllHooks` is `true` in your own settings and the
gate is off (with the gate on, Vespiary pins it to `false`). The file is deleted before each new
session, so a session never reads the last one's windows.

### Signing in on a headless server

A server has no browser, and the CLIs' usual logins either open one or wait for a redirect to
`localhost`, which a browser elsewhere can't reach. Instead of copying `auth.json` or
`.credentials.json` over from another machine, or a script that drives the CLI by hand, let
Vespiary run the login:

```sh
vespiary accounts login codex/me                      # device code: open the link, enter the code
vespiary accounts login codex/me --qr                 # the link as a QR code too, for a phone
vespiary accounts login claude/me                     # opens nothing; paste the code the page shows
vespiary accounts login claude/team --method console  # Claude Console (API billing) instead
vespiary accounts login claude/ci --method setup-token  # an OAuth token account: mints a new token
vespiary accounts login codex/me --url https://vespiary.example --token @~/.config/vespiary-token
```

The daemon that answers starts the provider's own login command as its own user, in the account's
home (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GROK_HOME` or `COPILOT_HOME`), with a minimal environment. It reads only
the link, the code and the outcome from the CLI's output, and shows them to you. The CLI prints them
and waits; it opens nothing, so the link works from your laptop or phone. The dashboard also shows
the link as a QR code to scan with a phone, and `--qr` draws one in the terminal; a Claude link is
long, so its code needs a terminal about 85 columns wide. When the CLI finishes, the daemon runs the
account's test and the provider status looks again. A sign-in waits at most 15 minutes and one runs
per account at a time. Leaving it any way before it ends cancels it: Ctrl-C, cancelling the code
prompt, a code the daemon refuses when stdin is not a terminal (on a terminal you are asked again),
closing the dialog or the browser tab. Starting again from the same token or browser session
replaces your own running sign-in. One whose follower is gone (another admin's terminal, a crashed
laptop) is stopped with `vespiary accounts login <id> --cancel` or the dialog's "Stop the running
sign-in", by any admin.
Logins live on the node that ran them: sign in on each node that runs the account's jobs, by
pointing `--url` at it or running the command there.

| Provider    | Methods (`--method`; the first is the default)                       | What you do                                                      |
| ----------- | -------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Claude Code | `claudeai` (`claude auth login --claudeai`), `console` (`--console`) | Open the link, sign in, paste the code the page shows            |
| Claude Code | `setup-token` (`claude setup-token`), for OAuth token accounts       | The same; the printed one-year token becomes the account's key   |
| Codex       | `device` (`codex login --device-auth`)                               | Open the link and enter the code                                 |
| Grok        | `device` (`grok login --device-auth`)                                | Open the link and enter the code                                 |
| Copilot     | `device` (`copilot login --device-code`)                             | Open the link and enter the code                                 |
| OpenCode    | None: its login is an interactive provider picker, per OS user       | Run `opencode auth login` on the node (`accounts login --print`) |
| Perplexity  | None: API keys only                                                  | Add an API key account                                           |

Codex's device code login must be turned on in your ChatGPT security settings, or by a workspace
admin, or the sign-in fails with a message saying so. Claude Code's and Codex's flows were checked
against Claude Code 2.1.352 and Codex 0.178.0; Grok's output is matched loosely (a link on an x.ai
host and a code of 4-12 letters or digits, with a digit or in capitals), since xAI doesn't document
it, and its link shows as soon as it is read even when no code matches. If a CLI changes its wording
and the sign-in can't find the link, `accounts login --print` still gives you the command to run by
hand.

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

For a login account, `accounts login` runs `claude auth login` on the node and asks for the code
the sign-in page shows ([Signing in on a headless server](#signing-in-on-a-headless-server)), and
`accounts test` runs `claude auth status`. For an OAuth token account, `accounts login` runs
`claude setup-token` and stores the token it prints. With an API key account, the tmux orchestrator
shows Claude Code's "use this API key?" prompt the first time it sees the key. Vespiary doesn't
answer it. An `orchestrator.needs_setup` alert tells you to run `vespiary orchestrator attach`
and review the prompt. See [Select prompts](architecture.md#select-prompts) for other dialogs.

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

`codex exec` (jobs and the headless orchestrator) always runs with `-c approval_policy="never"`:
nobody can answer it, so it would reject every request it asks, and Vespiary gates jobs with its own
approvals and the sandbox. The flag comes after `providers.codex.extraArgs`, so it wins over a `-c`,
a `--profile` and `config.toml` there, and `-a`/`--ask-for-approval` in `extraArgs` are dropped for
exec runs. The tmux orchestrator keeps `--ask-for-approval on-request`.

- An **API key** is passed as `CODEX_API_KEY`, which only `codex exec` reads. It works for jobs and
  the headless orchestrator (`vespiary orchestrator use codex --mode headless`), but Vespiary
  refuses to start the tmux orchestrator with one.
- A **ChatGPT login** account works for both. `vespiary accounts login <id>` signs it in with
  `codex login --device-auth` in the account's `CODEX_HOME` and shows you the link and code
  ([Signing in on a headless server](#signing-in-on-a-headless-server)).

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

- `cli`: xAI's Grok Build, with Vespiary's MCP server in the account's `GROK_HOME`. Vespiary reads
  Grok's own `streaming-json` events and fails a job whose turn did not finish (out of turns,
  refused, cancelled, blocked or stopped by a hook, or a stop reason Vespiary doesn't know). Its
  flags and events were checked against the guide built into the npm build that
  `vespiary install agents grok` installs (`@xai-official/grok` 1.0.112). Grok Build 2, the new CLI
  that combines the Grok CLI and the `agent` CLI (`grok --version` starts with `2.`), has not been
  checked: its public CLI reference lists neither `--prompt-file`, `--permission-mode` nor
  `--trust`, which Vespiary passes, so it may refuse Vespiary's jobs.
  `vespiary install agents grok --method native` runs xAI's install script, which installs Grok
  Build 2.
- `opencode`: OpenCode. It needs a model in `providers.grok.model` (for example `grok-4.7`), sent
  as `xai/<model>`.
- `auto` (default): Grok Build when it is installed, OpenCode otherwise.

Accounts take an xAI API key (`XAI_API_KEY`) or the CLI's login. Grok Build reads MCP servers only
from its config file, so the orchestrator needs an account, and a job without one runs on your own
login without Vespiary's MCP tools.

With Grok Build, only the orchestrator runs with `--trust`, so only it reads `AGENTS.md`. In a job,
trust would also load the checkout's own MCP servers, hooks and permission rules, so Grok Build jobs
ignore a repository's `AGENTS.md`.

## GitHub Copilot

```sh
vespiary install agents copilot
vespiary accounts add copilot --label me --cli-login --login
vespiary swarm use copilot
```

Jobs run `copilot` with the prompt on stdin and `--output-format=json`, and the orchestrator runs it
the same way in headless turns (`vespiary orchestrator use copilot`), resuming its
session with `--resume`. Copilot has a TUI, but the tmux driver doesn't know its screens yet, so
Vespiary refuses `--mode tmux`. Instructions go in `AGENTS.md`. Set a model in
`providers.copilot.model` (for example `gpt-5.3-codex` or `claude-sonnet-4.5`), or leave it empty
for Copilot's default.

Nobody can answer a permission prompt in a headless run, so runs get `--allow-all-tools`,
`--no-ask-user` and `--add-dir` for the job's extra writable folders; Vespiary's own approvals and
isolation gate the job. Read-only jobs get `--deny-tool=write`, which stops file edits but not the
shell. OS write confinement also applies to the shell. URLs stay behind Copilot's prompt, so the URL fetch tool is refused unless you add
`--allow-all-urls` or `--allow-url` in `providers.copilot.extraArgs`. Copilot's built-in MCP servers
are off (`--disable-builtin-mcps`): its GitHub server acts as the signed-in user, past Vespiary's
approvals. Vespiary's MCP server goes in `--additional-mcp-config`, its token in the environment.

- A **GitHub token** account (`--api-key -`) takes a fine-grained token with the "Copilot Requests"
  permission, passed as `COPILOT_GITHUB_TOKEN`. Classic `ghp_` tokens don't work. `accounts test`
  checks it against `api.github.com/user`, which doesn't prove a Copilot plan.
- A **login** account signs in with `copilot login --device-code` in the account's `COPILOT_HOME`.
  In **Connect GitHub Copilot**, scan the QR code or open the GitHub link and enter the device
  code. The CLI polls GitHub until you approve. Vespiary points `HOME` and `COPILOT_HOME` at a
  private staging directory and enables `storeTokenPlaintext` in the account and staged settings
  so the CLI can save a token without a terminal or system keychain. Guided sign-in requires a
  fresh, nonempty `authTokens` entry for the GitHub user reported by the CLI. Vespiary tests the
  staged login before atomically replacing the account's `config.json`. For legacy keychain installs,
  detection accepts a nonempty `logged_in_users` list only when both `authTokens` and `loggedInUsers`
  are absent. That list alone cannot complete guided sign-in. Isolated jobs get a copy of
  `config.json`. Their changes never
  go back to the account because the file also holds the folders Copilot trusts.

Copilot prefers `GH_TOKEN` over its saved login. A job with a GitHub git grant gets `GH_TOKEN`, so
on such projects a login account runs as the grant's token: use a token account there, since
`COPILOT_GITHUB_TOKEN` comes first. Copilot 1.0.128 reports premium requests without token counts. Vespiary counts tokens
only when the CLI supplies them. Flags and events were checked against GitHub's CLI reference and the changelog of
`@github/copilot` 1.0.128. The device flow was checked with that CLI against a local mock server.

## Perplexity

Perplexity runs through OpenCode. The default for new configurations is
`perplexity-agent/anthropic/claude-sonnet-5`. Explicit model selections are preserved.

- **Sonar** models (`sonar`, `sonar-pro`, `sonar-reasoning-pro`, `sonar-deep-research`) answer from web search and **cannot call tools**: no file edits, commands or MCP
  tools, so no orchestrating or reviewing either. Use them for read-only research jobs
  (`--mode ro`), such as "find out what changed in library X between versions 4 and 5".
- **Agent API** models (`perplexity-agent/<vendor>/<model>`) can call tools, so they can do
  read-write jobs, reviews and the orchestrator role. Examples are `anthropic/claude-sonnet-5`
  through Perplexity, or Perplexity's own `perplexity/kimi-k3`. Any `<vendor>/<model>` other than
  `perplexity/sonar*` goes to the Agent API.

```sh
vespiary accounts add perplexity --api-key -
vespiary queue add -p web --provider perplexity:sonar-pro --mode ro "Summarize the breaking changes in ..."
vespiary config set providers.perplexity.model anthropic/claude-sonnet-5   # Agent API
```

Vespiary refuses a Sonar model for the orchestrator role or a read-write job, instead of letting it
fail later.

## Local models (Ollama and MLX)

`ollama` and `mlx` run a model on the node's own GPU: no account, no API key, and no cost (usage
counts the tokens and records $0).

| Runtime                                                | Platforms                   | Server                                   | Models                                                                        |
| ------------------------------------------------------ | --------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------- |
| [Ollama](https://docs.ollama.com/)                     | Linux, macOS, Windows       | `ollama serve`, `http://127.0.0.1:11434` | `ollama pull`, named like `qwen3-coder:30b`                                   |
| [MLX](https://github.com/ml-explore/mlx-lm) (`mlx-lm`) | macOS on Apple silicon only | `mlx_lm.server`, `http://127.0.0.1:8080` | Hugging Face repos, such as `mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit` |

```sh
vespiary install agents opencode
vespiary install runtime ollama --model qwen3-coder:30b   # or: mlx --model mlx-community/...
vespiary swarm use ollama:qwen3-coder:30b
vespiary providers models ollama
```

**How it runs.** Both go through OpenCode, which drives any OpenAI-compatible server with tool
calls and Vespiary's MCP server, the same way for both runtimes. Vespiary writes the provider into
OpenCode's inline config for each run: OpenCode 2 has a built-in Ollama provider (it finds the
pulled models and which can call tools by itself) and gets MLX as an OpenAI-compatible provider at
`<url>/v1`; OpenCode 1 gets both as OpenAI-compatible providers. The other ways were weighed:

- Codex's `--oss` mode talks to Ollama, but Codex only speaks the Responses API, which
  `mlx_lm.server` lacks, so it would cover one runtime.
- Claude Code can run against Ollama's Anthropic-compatible endpoint, but it is built and tuned for
  Claude models, and it would not cover MLX either.

To use another local OpenAI-compatible server, set `providers.ollama.protocol` to
`openai`, set `providers.ollama.url` to the origin without `/v1`, and choose a model.
Vespiary lists `/v1/models` and uses OpenCode's compatible provider. Manage downloads on
the server. The inline custom model configuration allows 32,768 context and 4,096 output
tokens. For MLX on Apple silicon, use `vespiary orchestrator use mlx:<model>`.

Detection sends a 64-token probe asking the selected model to call `ping`. A structured
call within 15 seconds enables tooling. A failed probe leaves read-only research available
and reports why. An admin can run `vespiary providers models ollama --refresh` or the MLX
equivalent to probe other installed models. Refresh stops starting new probes after 30 seconds.
Remaining models show as unprobed until selected. Loading a cold model may take longer than the
probe timeout. Warm it on the server and refresh again.

**Detection.** `vespiary providers`, `GET /providers[/:id]`, the Agent CLIs card (Integrations →
Agents) and `vespiary doctor` show whether the runtime is installed (its CLI is on `PATH`, or its
server answers), whether the server answers at `providers.<id>.url`, its version and the models it
has. `vespiary providers models <id>` and `GET /providers/:id/models` list the models and mark the
configured one. Nothing logs in, so the "logged in" column shows the server's state instead. MLX
shows as unsupported on anything but `darwin-arm64`. Such a node never leases an `mlx` job (it asks
the queue for none, nor for a provider with `providers.<id>.enabled` off), so a mixed cluster hands
them to its Apple-silicon nodes; one that got there anyway fails it as retryable for another node to
take. The orchestrator runs on the node itself, so `orchestrator use mlx` is refused there up front.

**Macs.** MLX jobs need a Mac with the `agents` [capability](cluster.md#capabilities). A Mac joins
like any satellite (`vespiary init --join ... --capabilities agents`) and leases local-model jobs
only, `ollama` and `mlx`: the primary never hands it another provider's job, going by the platform
its node token first joined with. Its executor starts each job detached in its own process group, as
the daemon's user: there is no [agent user](security.md#agent-user), systemd unit or cgroup
accounting on macOS, and after a daemon restart a running job is recognized by its pid alone.
Neither local runtime has the gate or its own sandbox. Writable jobs on a Mac run with
the permissions of the node user
([what that reaches](security.md#agent-user)). The executor's tests run on Linux only, and no MLX
job has run on a real Mac yet: report what you find.

**Installing.** `vespiary install runtime <ollama|mlx> [--model <name>]` installs the runtime and
pulls the model, `--print` shows the commands and `--no-install` only pulls:

- Ollama on Linux runs Ollama's install script (`https://ollama.com/install.sh`), which installs a
  systemd service and asks for `sudo`. Where the daemon's user cannot sudo, run the printed command
  as an admin. On macOS it uses Homebrew (`brew install ollama`, `brew services start ollama`), on
  Windows winget (`Ollama.Ollama`). The model comes from `ollama pull`.
- MLX installs `mlx-lm` with `uv tool install` (or `pipx`), since macOS's Python refuses a plain
  `pip install`. mlx-lm has no pull command, so a one-token `mlx_lm.generate` downloads the model
  into the Hugging Face cache. Start the server yourself, for example from a launchd agent:
  `mlx_lm.server --model <repo> --host 127.0.0.1 --port 8080`. uv and pipx put the commands in
  their tool directory (`uv tool dir --bin`, usually `~/.local/bin`), which a launchd or systemd
  service's `PATH` lacks: when it is not on `PATH`, the installer runs them by full path and prints
  the `vespiary config set providers.mlx.command <dir>/mlx_lm.server` that points detection at it.

**Browsing and installing models.** Integrations → Models is a catalogue of about 40 popular
models (Qwen3 and Qwen3 Coder, gpt-oss, DeepSeek-R1, Gemma 3, Llama, Mistral, Devstral, Phi-4 and
more for Ollama, and their mlx-community conversions for MLX). Each model shows its license and
capabilities (tools, thinking, vision, embedding), and each size its download, the memory it needs
and whether it fits each node: on its GPU, partly on its CPU, CPU only, or too big. The memory is
the download plus a fifth, an estimate at the default context. A node's GPUs and memory come from
its host stats: NVIDIA cards through `nvidia-smi`, AMD cards through the amdgpu driver, and Apple
silicon, whose GPU can use about two thirds of the memory (three quarters above 36 GB). Other cards,
such as Intel Arc, are not seen, so such a node reads as CPU only. MLX sizes fit only Apple
silicon, and Install is off for them on other nodes. Above the catalogue, each node lists the models
it has, with size, when each was pulled and last used by a job, and whether it is in memory now.

```sh
vespiary models search coder --tag tools
vespiary models pull qwen3-coder:30b --node gpu-box
vespiary models ls
vespiary models rm qwen3-coder:30b --node gpu-box
```

**Install** and **Remove** need an admin, like the other integrations, and are audited as
`models.pull` and `models.remove`; they ask for no approval. A pull runs on the node in the
background (on a satellite, through its tunnel). The page and `models pull` ask that node for its
progress every second or two; `models pull` waits for the pull unless given `--no-wait`. Once
pulled, **Use for swarm** makes it the swarm's model on every node, after a dialog naming the nodes
that lack it. The model lists in the swarm and orchestrator pickers show this node's models only;
`ollama:<model>` or `mlx:<repo>` picks one on another node. An MLX model downloads into the Hugging Face cache through `mlx_lm.generate`, as `install
runtime` does; mlx-lm cannot remove a model, so remove it on the node (`huggingface-cli
delete-cache`). Another member of the cluster lists and installs its models from its own
dashboard, since members hold no tunnels to each other.

Ollama's library has no public API, so the catalogue is a curated file in the repository
(`src/providers/local/catalogue.json`). `node scripts/refresh-model-catalogue.mjs --write` reads
each model's page on ollama.com and each MLX repo's Hugging Face model API again, and keeps the
list of models and their curated license as they are. The `search_models` MCP tool gives agents the
same catalogue, read only.

**Capacity.** One GPU serves one generation well, and a second model would share its memory, so
each node runs one job per local provider at once (`providers.<id>.maxConcurrentJobs`), whatever
its overall capacity. Other providers' jobs still fill the remaining slots. A node whose platform
cannot run the runtime, or with the provider disabled, takes none. A node where Ollama is enabled
but not installed still takes Ollama jobs and fails them as retryable, so in a cluster either
disable the provider on such nodes or give the nodes with the runtime a label
(`init --join ... --labels gpu`) and queue local jobs with that label.

**Context.** Coding agents send long prompts. Ollama's default context window is far smaller than
they need, and it silently cuts the prompt: run the server with `OLLAMA_CONTEXT_LENGTH=32768` or
more (in its systemd unit, or the app's environment on macOS and Windows). `mlx_lm.server` uses the
model's own context.

**Roles.** Any role works as long as the model calls tools reliably. A coding model in the 30B
range does swarm jobs and reviews; the orchestrator role works but small models lose track of a
long plan, so a hosted model is the safer orchestrator. Both rely on OpenCode permissions for writable jobs. Read-only jobs also require OS write confinement.

`providers.<id>.url` may point at a runtime on another host, but each node then shares that one
GPU, and the per-node limit no longer protects it.

**Tested so far.** The OpenCode config Vespiary writes (OpenCode 2's built-in `ollama` provider
with `settings.baseURL`, and MLX as an OpenAI-compatible provider) was checked against the
`@opencode/cli` 2.6.1 binary and covered by tests with fake servers. A run against a real Ollama
(at its default URL and a custom one) and a real `mlx_lm.server` on Apple silicon, with tool calls
and Vespiary's MCP server, has not been done yet: report what you find.

## Versions

`vespiary install agents claude` installs the latest release, and `claude@2.1.346` installs that
one. `vespiary doctor` shows what is installed. The container image has no agent CLI unless it is
built with one ([deployment/docker.md](deployment/docker.md#agent-clis)).

Agent CLIs change their flags often, so pin the versions you run in production and upgrade on
purpose. If a new CLI version breaks a run, open an issue.
