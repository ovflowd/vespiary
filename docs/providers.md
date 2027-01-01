# Providers

A provider is an agent CLI that Vespiary runs. Any of them can be the swarm, and most can be the
orchestrator. Vespiary runs jobs through the vendor's own CLI, so you get the
CLI's tools, sandbox and session handling, and the vendor's terms apply.

| Provider     | CLI                                                               | Orchestrator               | Swarm | Gate | Sandbox          | Accounts                               |
| ------------ | ----------------------------------------------------------------- | -------------------------- | ----- | ---- | ---------------- | -------------------------------------- |
| `claude`     | Claude Code (`@anthropic-ai/claude-code`)                         | yes                        | yes   | yes  | permission modes | API key, OAuth token, login            |
| `codex`      | Codex (`@openai/codex`)                                           | yes                        | yes   | no   | yes              | API key, login                         |
| `opencode`   | OpenCode (`@opencode/cli`, or v1 `opencode-ai`)                   | yes                        | yes   | no   | no               | API key of the model's provider, login |
| `grok`       | Grok Build (`@xai-official/grok`), or OpenCode with `xai/` models | yes                        | yes   | no   | permission modes | API key, login                         |
| `copilot`    | GitHub Copilot CLI (`@github/copilot`)                            | headless only              | yes   | no   | no               | GitHub token, login                    |
| `perplexity` | OpenCode with Perplexity models                                   | Agent API models only      | yes   | no   | no               | API key                                |
| `ollama`     | OpenCode with a model in Ollama on the node                       | yes (weak models struggle) | yes   | no   | no               | none                                   |
| `mlx`        | OpenCode with a model in `mlx_lm.server` (Apple silicon)          | yes (weak models struggle) | yes   | no   | no               | none                                   |

**Gate** is the [confirmation gate](security.md#the-confirmation-gate), a Claude Code hook. Other
providers don't have it: only their sandbox and their own approval prompts stand between an agent
and a destructive command.

Read-only reviews of a parent Git job require Linux bubblewrap. Run `vespiary doctor`
to check namespace support. Providers run in a writable export of the parent commit.
After setup, checks in the export can read Git history at the reviewed commit. The
export has a private read-only index, branches and tags from the checkout, and no
remote credentials. The [limits on file project history](security.md#file-remotes)
still apply. The checkout and host files outside scratch are mounted read-only, and processes
outside the sandbox cannot be signaled from it. Managed accounts use a private
[copy of their login files](#logins-that-jobs-share) in scratch. Temporary files and
the npm cache stay in scratch. See [review dependencies](design/project-sources.md)
for the opt-in install.

The project's setup command runs first, with a home of its own. It can write only there
and in the export. When all of its processes have ended, the reviewer's CLI starts with an
empty home and empty configuration folders. Checks that need what setup installed in its
home find it under `$VESPIARY_SETUP_HOME`.

A reviewed commit does not instruct its own reviewer. Vespiary takes `CLAUDE.md`, `AGENTS.md`
and the other files and folders that agent CLIs load by themselves (`.claude`, `.codex`,
`.opencode`, `.mcp.json`, `.github/copilot-instructions.md` and the like) out of the export
and puts the texts of the default branch there (instructions, rules and skills), from the commit
where the work left it. Settings, hooks, MCP servers and plugins stay out, as they can start
programs of the reviewed commit. Without such a commit the reviewer gets none, nor in a project
that has no default branch set (`vespiary projects set <name> branch main`). A project on a
file server gets those of its last pull. A file that the instructions refer to is the reviewed
one. The checkout keeps the reviewed versions, so the reviewer can still read them as files
under review.

Pick a provider per role, and a model with `provider:model`:

```sh
vespiary orchestrator use claude
vespiary swarm use codex
vespiary config set swarm.review.provider claude   # another vendor's review catches other mistakes
vespiary queue add -p web --provider opencode:anthropic/claude-sonnet-5 "..."   # one job
```

`provider:model` works in `orchestrator use`, `swarm use` and `--provider`.

## Choosing a model

Search **Model** by name or ID. The first option leaves the choice to defaults.
**Other…** accepts a custom ID, including a local tag such as `qwen3:8b`. A star marks a
preferred model. The badge shows the reported context window or the published model capacity.
A **?** means the window is unknown. A runtime or account can impose a smaller limit.
The picker groups aliases with the full model name and keeps separate choices for different
windows. Saved aliases still follow the provider. Claude Code aliases appear in the list only
when the selected account or all eligible accounts agree on the version.

The catalogue combines built-in and configured names with the Codex login's cached list
and model lists returned for enabled Anthropic, OpenAI, xAI and Perplexity API keys.
Vespiary caches those reports for five minutes. An admin can use **Refresh models** to
check again. Disabled choices explain known account restrictions. An incomplete list
or a failed lookup leaves access uncertain. For Ollama and MLX, select a node to see
its installed models. Without a node the picker lists installations across the cluster.

Claude Code accepts `--effort` with `low`, `medium`, `high`, `xhigh` or `max` on
supported models. Codex accepts `low`, `medium` or `high` through
`-c model_reasoning_effort="high"`. Other providers have no effort control.

An empty choice names what it stands for. **Swarm default**, **Project default** or **Node default**
shows the model or effort those settings give. **Provider default** shows the model in the
provider's settings, with **Set in Settings** under it. Where no setting gives one, the name is the
CLI's, such as **Claude Code default**, with its current model when reported. Otherwise the picker
uses its last run without a chosen model, on the chosen account if it ran there.

The effort line rings the level an empty choice comes to:

- A level from Vespiary's settings is the one the run gets.
- Otherwise it is the CLI's own level for that model, where that is known: the level
  [Claude Code documents](https://code.claude.com/docs/en/model-config#adjust-effort-level) for the
  model, or the one in the model list of a signed-in Codex account. The login, an organization or
  the node can set another one.
- Where neither says, the line has no ring and the CLI chooses.
- Where the provider's `env` or `extraArgs` set the level, the line has no ring and says so.
- A queued job shows what it was queued with, so a level it names none of is its CLI's, whatever was
  saved since.

### A provider's own default

An admin can save the model, and for Claude Code and Codex the effort, that a run gets when nothing
else chooses them. Open **Models** (sparkles) on an agent card under **Integrations > Installed**
or beside the account or provider under **Integrations > Agents**. Choose the model and effort,
then select **Make provider default**. The choice applies to every account of that provider.
Use **Clear provider default** to remove it.

For Ollama and MLX, the model **Test** checks is the one the card shows: `providers.<id>.model`
follows the first preferred model whenever there is one. Changing `model` replaces that first entry
and keeps the remaining retry choices. An unavailable model stays selected until you change it.
**Settings → Agents** shows when it is missing and lists the models the server on this node offers.

The pickers that choose a run's or a role's model have the same button. You can also set them in **Settings** or with the CLI:

```sh
vespiary config set providers.claude.preferredModels '["claude-opus-5-5"]'
vespiary config set providers.claude.defaultEffort high
```

**Let Claude Code choose** (or **Clear provider default**) removes them, including the rest of the
preferred models. From the CLI, set `preferredModels` to `[]` and `defaultEffort` to `null`, and for Ollama
and MLX also `model` to `null`.

The first that applies wins:

1. The job's own choice.
2. The project's `providerOverrides`.
3. The node's preference.
4. For the model, the first preferred model, then the swarm's `model`, then the provider's `model`
   setting where it has one.
5. For the effort, the swarm's `effort`, then the provider's `defaultEffort` where the model has
   that level. The swarm's settings apply to the swarm's provider only.
6. The CLI.

A job with a model of its own passes over a level from these settings that the model lacks. A queued
job keeps what it was queued with until you change it. `--effort` or `CLAUDE_CODE_EFFORT_LEVEL` in a
provider's `extraArgs` or `env`, and `model_reasoning_effort` in Codex's `extraArgs`, beat every
level above.
An orchestrator takes its own `model` and `effort`, else its provider's default, and a session that
runs keeps what it started with until it restarts.

## Accounts

An account is one credential for one provider, and a provider can have several. Automatic runs are
[divided between them by weight](#account-weights). An account sits out for 15 minutes after a job
hits its rate limit, or after a failed `accounts test`, and until the reset after a usage limit.
`vespiary usage --by account` shows tokens and costs per account.

```sh
vespiary accounts add claude --label team --api-key -
vespiary accounts add claude --label me --oauth-token -     # from `claude setup-token`
vespiary accounts add codex --label me --cli-login --login   # signs it in right away
vespiary accounts login codex/me                            # sign it in again later
vespiary accounts test <id>
vespiary accounts update claude/team --weight 3              # three times the runs of weight 1
```

Choose **Account** on a new job or **Run again**. A pin waits for that account unless you
enable **Allow failover**. If it is disabled, signed out or limited, job details show why, and until
when if it is known, and **Switch to Automatic** clears the pin. The account used by the latest
attempt is recorded separately. Automatic stays within the provider. When none of its accounts can
run, work can [move to another provider](#failover-to-another-provider). Providers with no enabled
managed account use their default CLI login for Automatic jobs, never for pinned ones. When no live
node can run a job, for example because no satellite has a usable account for its pin, job details and
queue holds show the reason.

Set defaults with `account` and `accountFailover` in `orchestrator`, individual orchestrator
instances, `swarm` and `swarm.review`. Existing pins stay strict. An orchestrator checks
its account on guard ticks. Changing accounts starts a new conversation, so it waits until the
agent is idle and its prompt is empty; orchestrator status shows what it waits for, and unsent text
raises an alert after five minutes. A blocked pin
appears in orchestrator status and can be switched to Automatic on its settings form.

```sh
vespiary queue add -p web --provider claude --account ac_example --account-failover "Review logs"
vespiary queue again j_example --account auto
```

For REST, send `accountId` and optional `accountFailover: true` on enqueue or run-again.
Omit the ID to inherit the default on enqueue or retain the choice on run-again; the flag then
applies to that account. Send
`accountId: null` for Automatic, including on `PATCH /jobs/:id/model` for a queued job.
MCP uses `account_id` and `account_failover`. Worker-created jobs inherit their parent’s
account policy.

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

### Logins that jobs share

A subscription login of Claude Code, Codex or Grok expires after some hours or days, and the CLI
renews it by itself. Renewing replaces its refresh token, so every other copy of the login stops
working.

On an install with an [agent user](security.md#agent-user), and for read-only reviews, a job never gets the
account's own folder. It runs with a copy of the login file. While it runs, the node compares that
copy with the account's own login about once a second:

- When a job's CLI renewed the login, the account gets it, and so do its other jobs on that node.
- When the orchestrator or a person renewed it, or signed in again, the running jobs get that one.
- When nothing changed, nothing is written.

An agent can write its copy, so Vespiary checks it before it goes to the account:

- It must be a regular file of at most 1 MiB, with a complete login in the form the CLI writes.
- It must be newer than the account's login, unless that is still the one the job was given.
- It must belong to the same person and organisation, if the file says whose it is. The files of
  Codex and Grok do. Claude Code's file doesn't name its owner, so a login of another Claude account
  can't be told apart there.
- Only the tokens and what belongs with them are copied, never other settings in the file.
- A cleared login is never copied, nor is anything from a job that ended because it was signed out.
- If another CLI clears the account's login after a job renewed it, the account gets that login back
  from a job that still holds it. This happens once, because a login cleared again was refused itself.

An agent needs a working login, so a hostile one can always use it up and sign the account out.

If a job is refused because its login was renewed elsewhere, it goes back to the queue without using
up an attempt and starts with the new login. The account counts as signed out only when its own
newest login is refused. Only the CLI's own message about its login counts. A 403, which can also
mean a refused model or region, and text that quotes another service do not.

Jobs in the account's own folder, and an orchestrator in headless mode, get the same second try.
There Vespiary can't tell whether their own CLI or another one renewed the login, so a second refusal
in a row signs the account out.

What the CLIs do when their login has been renewed elsewhere:

| CLI         | Reads the file again before it renews                               | If the new login comes too late                                                               |
| ----------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Claude Code | Yes, and once more after a refused renewal and after a 401          | It clears its login and the job ends as signed out; Vespiary runs it again                    |
| Codex       | Yes, and it uses the new login if it is of the same ChatGPT account | The turn fails but the file stays; Vespiary runs the job again                                |
| Grok        | Yes, and it uses changes to `auth.json` from the next API call on   | It looks for a newer login after a refused renewal; if it still fails, Vespiary runs it again |

This comes from the published packages, not from vendor promises: the script of Claude Code 2.1.112
and the messages in 2.1.356, the source of Codex 0.179.0, and the guide and messages in the Grok
Build 1.0.116 binary.

### Account weights

Each job and each new orchestrator conversation draws one of the provider's signed-in, enabled
accounts. An account's chance is its weight times the percentage left in its fullest 5-hour or
weekly [window](#usage-windows), or 100 when none was reported. With the same usage, weights of 3
and 1 give 75% and 25% of the runs. When the first account has used 80% of its window, its part
falls to 38%.

An account that has used 90% or more only gets runs while no other account is below that. An account
at its limit is skipped until the reset. A job that hits the limit goes back to the queue without
using up an attempt and runs on another account. When none is left, it goes to [another
provider](#failover-to-another-provider) you listed, or waits for the first reset.

To keep an account as a spare, give the main account weight 1000 and the spare 1. The spare then gets fewer than one
run in a hundred until the main account has used 90% of a window.

Weights go from 0 to 1000 and start at 1. Weight 0 keeps an account for the runs pinned to it.
Change a weight with `vespiary accounts update <id> --weight <n>`, with `PATCH /api/v1/accounts/<id>`,
on the account's page or by selecting it in **Integrations → Agents**, which also shows the share of
the next runs each account gets now. `vespiary accounts ls`, `GET /api/v1/accounts` and the MCP tool
`accounts_status` show the same share.

An orchestrator keeps its account, and with it the conversation, until the account reaches its limit
or gets weight 0 while another account is free. With none free, it moves to another provider or
waits for the reset. One on the CLI's own login changes to an account you added once that login hits
its limit.

### Failover to another provider

Another account of the same provider always comes first. When none can run, because it is signed out,
disabled, at its usage limit or kept for pinned runs (weight 0), work can go on with another
provider.

**Orchestrators** do this once you turn it on. During an outage, or when its CLI fails twice in a
row, an orchestrator then moves to the first provider of its list that has a working account in
Vespiary. The usual list is Claude Code, Grok and Codex. It returns once its own provider works
again. A single error or a short rate limit never moves it.

- It is off by default. An orchestrator that stays waits for the reset of a usage limit and then
  [tries again](architecture.md#usage-limits).
- Any account you added can be used, drawn by weight, except those of weight 0. One with an API key
  is billed per use, and heartbeats and reminders go on there too. A CLI's own login without an
  account is never used as a fallback.
- Only Claude Code has the [confirmation gate](security.md#the-confirmation-gate), so an
  orchestrator that moves away from it works without one until it returns.
- Vespiary tests an account before it moves there, unless a test passed within the last day. API keys
  are checked against the vendor's model list, which costs no tokens.
- The move waits until the agent is idle and its prompt is empty, like a change of accounts. A
  terminal whose prompt Vespiary cannot read (Grok, OpenCode, Copilot) is left alone while it runs.
- A fallback starts from the board, the queue and the open requests, not from the conversation, with
  its provider's default model. Grok, and Codex with an API key, run in headless turns.
- It returns after at least five minutes there, once it has been idle for 30 seconds, and then
  resumes its old conversation. Requests that are still open go back with it.
- A provider at its limit is left alone until the reset, and one that fails or hits its limit for at
  least 5 minutes. If it fails again within an hour of its next start, that becomes 10 minutes, then
  20, up to 6 hours. Restart the orchestrator to end that wait. A limited account still waits for
  its reset, while a CLI's own login is tried again. An account you add to that provider is used
  without waiting for the login's reset.
- If the fallback stops working too, the orchestrator goes to its own provider if that can run, else
  to another account of the fallback, else to the next provider. If nothing can run, it ends there
  and its status shows what its own provider waits for. It starts again with the first one that can
  run, but never on an account or CLI login before its limit resets.
- Each move raises an `orchestrator.moved` alert. The orchestrator's page and `vespiary
  orchestrators status <id>` show which provider it stands in for and why.

```sh
vespiary orchestrators set main --fallbacks auto         # the usual order
vespiary orchestrators set main --fallbacks codex,grok   # your own order
vespiary orchestrators set main --fallbacks none         # never move
```

In the dashboard, use **Move to another provider during an outage** on the orchestrator's page.

**Jobs** move only when you list targets, since a job's model matters more. A review whose provider
Vespiary picked can also [move without one](cli.md#job-models-and-fallback-order).

```sh
vespiary swarm fallbacks set grok codex:gpt-5.5
```

A job that hits a limit goes back to the queue without using up an attempt, and the next node to
lease it takes the first target that can run. Its page shows the switch and the reason. Pinned jobs
wait for their account. See [job models and fallback order](cli.md#job-models-and-fallback-order).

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
login". [Scheduling](#account-weights) uses the 5-hour and weekly windows. Claude's per-model weekly
windows (Opus, Sonnet) are shown but never take the whole account out. `vespiary usage limits`,
`vespiary accounts ls`, `GET /api/v1/usage/limits` and the dashboard's Integrations (Agents), Usage
and Overview pages show them.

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
(`<home>/bin/node <home>/bin/vespiary status-line --out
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
Logins live on the node that ran them, so sign in on each node that runs the account's jobs
([Signing in on a satellite](#signing-in-on-a-satellite)). On another member of a PostgreSQL
cluster, point `--url` at it or run the command there.

| Provider    | Methods (`--method`; the first is the default)                       | What you do                                                      |
| ----------- | -------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Claude Code | `claudeai` (`claude auth login --claudeai`), `console` (`--console`) | Open the link, sign in, paste the code the page shows            |
| Claude Code | `setup-token` (`claude setup-token`), for OAuth token accounts       | The same; the printed one-year token becomes the account's key   |
| Codex       | `device` (`codex login --device-auth`)                               | Open the link and enter the code                                 |
| Grok        | `device` (`grok login --device-auth`)                                | Open the link and enter the code                                 |
| Copilot     | `device` (`copilot login --device-code`)                             | Open the link and enter the code                                 |
| OpenCode    | None: its login is an interactive provider picker, per OS user       | Run `opencode auth login` on the node (`accounts login --print`) |
| Perplexity  | None: API keys only                                                  | [Create and test a project key](providers-perplexity.md)         |

Codex's device code login must be turned on in your ChatGPT security settings, or by a workspace
admin, or the sign-in fails with a message saying so. Claude Code's and Codex's flows were checked
against Claude Code 2.1.352 and Codex 0.178.0; Grok's output is matched loosely (a link on an x.ai
host and a code of 4-12 letters or digits, with a digit or in capitals), since xAI doesn't document
it, and its link shows as soon as it is read even when no code matches. If a CLI changes its wording
and the sign-in can't find the link, `accounts login --print` still gives you the command to run by
hand.

### Signing in on a satellite

Never copy a login to another machine. Providers replace its refresh token on use, so the first
machine that refreshes it signs all the others out. Give each satellite its own login for the same
account instead, from the primary:

```sh
vespiary accounts login codex/me --node gpu-box            # the link and code of gpu-box's own CLI
vespiary accounts login claude/me --node gpu-box --qr      # paste the code the page shows, as usual
vespiary accounts login codex/me --node gpu-box --cancel   # stop the one running there
```

In the dashboard of the [lead node](cluster.md#how-leadership-works), go to **Integrations**, then
**Agents**. Under **Agent CLIs on other nodes**, each satellite that runs agents has a closed row
that says whether it is offline, has not reported, or how many CLIs need a sign-in. Those that need
attention come first; from 11 satellites on there is a search, and beyond 50 there are pages. Open a
row for which CLIs it has, their versions and whether its jobs find a login. Choose **Sign in** or
**Sign in again** on a row (Claude Code, Codex, Grok and Copilot; owners only). The dashboard uses
the provider's account, asks which one when there are several, and adds one when there is none.
Where the primary runs that provider too, it has you sign a new account in on the primary first:
once a node has an account, its jobs use it instead of the CLI's own login. The same sign-in is on
the account's own page, under **Other nodes**.

- A satellite reports its CLIs with its heartbeat and looks again about every 10 minutes, so one you
  installed or signed in by hand there can take that long to show.
- A satellite that is offline shows what it last reported, without **Sign in**. One that runs an older
  Vespiary has no report: update it to see its CLIs.
- From then on, its jobs of that provider use the account, not the satellite's own CLI login.
- Installing a missing CLI is done on the satellite itself; the copy button gives the command.
- Only the lead node lists other nodes. A member's own dashboard shows its own CLIs alone.
  Members of a PostgreSQL cluster have no tunnel: use their own dashboard. They share the accounts,
  so sign a new one in on each of them too, or their jobs of that provider can wait.

The satellite runs the provider's CLI and keeps the login. Only the link, the code and the outcome
travel over its [tunnel](cluster.md#the-tunnel). Once the sign-in works, the satellite adds the
account with the primary's id, label and weight, so jobs pinned to it can run there. The terms an
owner accepted for the account on the primary count on the satellite too. A sign-in that ends any
other way leaves nothing behind, unless the satellite's daemon was killed meanwhile: then the next
try names the command that removes the folder. Repeat the command to sign the account in again.

- It works for enabled `--cli-login` accounts of Claude Code, Codex, Grok and Copilot. API keys and
  OAuth tokens are secrets of the primary, which it doesn't send to nodes.
- The satellite needs the provider's CLI (`vespiary install agents codex` there) and its tunnel. A
  satellite with `cluster.transport: https` can't be reached from here, and one from before 0.2
  says to update it. Both sides must know the same version of the provider's terms.
- A folder that is already there for the account is refused, since it may hold a copied login. The
  message gives the command that removes it. An account the satellite added by itself is never
  touched: when it has the same provider and label, rename or remove it there first.
- If the tunnel drops, the sign-in goes on. You still see its link, and the result once the
  satellite is back. A sign-in nobody can reach ends by itself after 15 minutes.
- Each satellite finds out about a usage limit by itself. An account added both by hand and from the
  primary counts as two.

From then on the account follows the primary. What you change there reaches the satellite with its
next heartbeat, within 15 seconds:

- **Label, weight and terms** are the primary's. What you change of the first two on the satellite is
  replaced.
- **Disabled** on the primary, the account goes off on the satellite. Jobs that already run go on.
  Enable it on the primary and it comes back, unless somebody disabled it on the satellite itself:
  that stays until you enable it there.
- **Removed** from the primary, it goes off, and the satellite deletes its login as soon as no job and
  no sign-in there can still use it. `vespiary accounts rm` on the satellite deletes the login from
  that satellite in the same way.
- **Unknown to the primary**, for example after you restored an older backup, it only goes off. Its
  login stays, and it comes back if the primary knows it again. The accounts of its old primary go off
  in the same way when a satellite joins another one, and a primary with a new
  [master key](configuration.md#the-master-key) counts as another one. Remove them on the satellite
  if you no longer need them.
- **Signed out**, it stays on, and jobs pinned to it wait until you sign it in again.

Accounts you added on the satellite itself are never changed. If one of them has the label you give an
account on the primary, that account keeps its old label on the satellite, or shows its id there once
another account got the old label. The satellite's log names the two commands that solve it.

While every account a provider has on a satellite is off, and one of them came from the primary, the
satellite takes no unpinned jobs of that provider. It doesn't fall back to the CLI's own login there.
Once the accounts are removed it does, as any node without accounts.

`stats.logins` of the node in `GET /api/v1/nodes` says of each of these accounts whether it is signed
in there, and what stops it from following.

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

### Jobs through the ACP adapter

A job can run Claude Code through the
[Agent Client Protocol](https://agentclientprotocol.com) adapter,
`@agentclientprotocol/claude-agent-acp`, instead of `claude -p`. **It is off by default and new.**
Vespiary's tests run it against a stand-in: neither the real adapter nor a real sign-in has been
tried yet, so treat it as a trial and check it for real before you turn it on.

```sh
vespiary install acp claude            # on each node that should use it
vespiary providers conform claude --acp # the live checks, which work while it is off
vespiary providers acp claude on       # once, for the cluster
```

[`conform --acp`](#checking-a-provider-for-real) runs every check as a job would run it through the
adapter, and two that try its traps. Turn it on only if all pass.

`install acp` runs `npm ci --omit=optional --ignore-scripts` with the lockfile of the release, in
`$VESPIARY_HOME/acp/claude/<version>`: exact versions, no install scripts and no bundled CLI, as
the adapter starts your `claude`. Run it as the daemon's user. Nothing else installs or updates
it. After an upgrade that pins another version, jobs use the CLI until you run it again.
`vespiary install acp claude --remove` deletes it. `--print` says what would run.

Only a job's own run uses it. Reviews, the orchestrator, the merge queue's jobs, first fixes and
conflict repairs keep the CLI, and so does a job when any of these holds:

- the switch is off, or its node lacks the pinned version, or runs on Windows;
- Claude Code is older than 2.1.327;
- `providers.claude.extraArgs` is set, or `permissionMode` is `dontAsk`, which the adapter lacks;
- a flag of the run has no form in the protocol;
- the adapter does not start a session within two minutes, cannot use the run's permission mode,
  or starts Claude Code in a way Vespiary does not expect.

A run whose agent moves to a narrower mode goes on, as Claude Code does for a model without
`auto`. One that moves to a wider mode ends.

Each job the switch is about keeps that record. Its page and `vespiary jobs show` name the
adapter's version it was handed to and, when the CLI ran instead, why (`metadata.acp` in the API).
The version stays when a later attempt uses the CLI. To list the jobs that were handed to it:

```sh
vespiary jobs ls --json | jq -r '.jobs[] | select(.metadata.acp.version) | .id'
```

`jobs ls` shows one page at a time, and `--before <id>` gets older ones.

**Once the prompt is sent there is no
fallback:** a failure then is the job's, so nothing runs twice. The output, the live view, the
token counts and resumed sessions are the CLI's own records, so switching on or off needs nothing
else. Nobody is asked for permissions: a call that needs one is refused, as with `claude -p`. See
[what the adapter may do](security.md#the-acp-adapter).

## Codex

```sh
vespiary install agents codex
```

Jobs run `codex exec`, and the orchestrator runs `codex` in tmux. Instructions go in `AGENTS.md`.
Read-write jobs use `providers.codex.sandbox` (default `workspace-write`, with network unless
`providers.codex.networkAccess` is off), and read-only jobs use `read-only`. The sandbox keeps
`.git` read-only, and for a worktree also the git directory its `.git` file points to, so Codex
agents cannot commit: their prompt tells them to leave changes uncommitted, and Vespiary commits
(and pushes, when it pushes the branch) when the job ends. Nothing that writes the index works for
them either, such as `git add`, `git merge` or lint-staged: the prompt says so, and Vespiary stages
their resolution of a merge conflict. Only `danger-full-access` lets them commit themselves. On a node with an [agent user](security.md#agent-user), Vespiary's own
bubblewrap takes the place of `workspace-write`, which needs `providers.codex.networkAccess` on.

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

Codex's sandbox uses Linux user namespaces (Bubblewrap and seccomp). For containers, use the
[Docker](deployment/docker.md#review-isolation) or
[Kubernetes](deployment/kubernetes.md#review-isolation) profiles to allow Bubblewrap to run.
For jobs that can use the container as the boundary, `providers.codex.sandbox` also supports
`danger-full-access`. Read-only Codex jobs use its `read-only` sandbox and need Bubblewrap.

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

Grok Build allows Git inspection, file reads, searches, directory listings and project checks.
Writable jobs use `acceptEdits`. Reviews and read-only jobs use `dontAsk` with editing tools
disabled. They run in Grok's read-only sandbox (requires bubblewrap on Linux) unless Vespiary
already confines them in a disposable review export.

Vespiary allows exact commands from the merge queue and Git landing checks when each argument
is a simple word. The checkout's `test`, `lint` and `typecheck` scripts enable their npm commands.
Scripts starting with `node --test` or `tsc` also enable `node --test` or `npx tsc`.

A `permission required` error stops the job on the first attempt, even if Grok exits successfully.
Review the command before adding a rule in **Settings → Agents → Grok → Allowed commands** or on
Grok's row in **Integrations → Agents**. For example, to allow a Cargo test prefix, run

```sh
vespiary config set providers.grok.allowRules '["Bash(cargo test)"]'
```

These rules apply across projects, including reviews. Plain commands match prefixes, including
longer words. A glob like `Bash(cargo test *)` requires a space before further arguments.
Settings do not accept `--always-approve`, its aliases `--yolo` and
`--dangerously-skip-permissions`, or `bypassPermissions` in Grok's extra arguments.
Grok through OpenCode uses OpenCode's permissions.

To check a local Grok Build binary against a model stub, set `VESPIARY_TEST_GROK` to its absolute
path and run `node --test src/providers/grok/__tests__/contract.test.mjs`.

## GitHub Copilot

```sh
vespiary install agents copilot
vespiary accounts add copilot --label me --cli-login --login
vespiary swarm use copilot
```

Jobs run `copilot` with the prompt on stdin and `--output-format=json`, and the orchestrator runs it
the same way in headless turns (`vespiary orchestrator use copilot --mode headless`), resuming its
session with `--resume`. Copilot has a TUI, but the tmux driver doesn't know its screens yet, so
Vespiary refuses `--mode tmux`. Instructions go in `AGENTS.md`. Set a model in
`providers.copilot.model` (for example `gpt-5.3-codex` or `claude-sonnet-4.5`), or leave it empty
for Copilot's default.

Nobody can answer a permission prompt in a headless run, so runs get `--allow-all-tools`,
`--no-ask-user` and `--add-dir` for the job's extra writable folders; Vespiary's own approvals and
isolation gate the job. Read-only jobs get `--deny-tool=write`, which stops file edits but not the
shell. URLs stay behind Copilot's prompt, so the URL fetch tool is refused unless you add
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

Copilot prefers `GH_TOKEN` over its saved login, but Vespiary gives jobs no `GH_TOKEN`, also not in
projects with a Git account. Vespiary counts tokens when Copilot emits `assistant.usage`.
Versions that report only premium requests show no token usage. Flags and events were checked
against GitHub's CLI reference and the changelog of `@github/copilot` 1.0.128. The device flow was
checked with that CLI against a local mock server.

## Perplexity

Perplexity runs through OpenCode. Enable it and [create and test an API key](providers-perplexity.md)
before running a job. What a job can do depends on the model:

- **Sonar** models (`sonar`, `sonar-pro`, `sonar-reasoning-pro`, `sonar-deep-research`; the default
  is `sonar-pro`) answer from web search and **cannot call tools**: no file edits, commands or MCP
  tools, so no orchestrating or reviewing either. Use them for read-only research jobs
  (`--mode ro`), such as "find out what changed in library X between versions 4 and 5".
- **Agent API** models (`perplexity-agent/<vendor>/<model>`) can call tools, so they can do
  read-write jobs, reviews and the orchestrator role. Examples are `anthropic/claude-sonnet-5`
  through Perplexity, or Perplexity's own `perplexity/kimi-k3`. Any `<vendor>/<model>` other than
  `perplexity/sonar*` goes to the Agent API.

```sh
vespiary queue add -p web --provider perplexity --mode ro "Summarize the breaking changes in ..."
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
Neither local runtime has the gate or a sandbox on any platform, so a Mac runs them as a Linux node
without an agent user does, and a job there can act as the node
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
long plan, so a hosted model is the safer orchestrator. Neither has the gate or a sandbox: like
OpenCode, only its own permission prompts stand between the agent and a destructive command.

`providers.<id>.url` may point at a runtime on another host, but each node then shares that one
GPU, and the per-node limit no longer protects it.

**Tested so far.** The OpenCode config Vespiary writes (OpenCode 2's built-in `ollama` provider
with `settings.baseURL`, and MLX as an OpenAI-compatible provider) was checked against the
`@opencode/cli` 2.6.1 binary and covered by tests with fake servers. A run against a real Ollama
(at its default URL and a custom one) and a real `mlx_lm.server` on Apple silicon, with tool calls
and Vespiary's MCP server, has not been done yet: report what you find.

### Whose server is used

Any local user can listen on a free port, so Vespiary looks at who runs the server at
`providers.<id>.url` before it uses one on this machine. It uses a server run by:

- `root`, which includes a container whose port Docker publishes ([one
  exception](#roots-servers-while-smc-is-loaded))
- `ollama`, the user of Ollama's own service
- the user the daemon runs as
- the user you name in `providers.<id>.serverUser`

An Ollama installed as a service needs no setting. If you start the server as yourself while the
daemon runs as `vespiary`, name yourself:

```sh
vespiary config set providers.ollama.serverUser anna
```

Each satellite has its own settings, so run this on the machine with the server. Until then the
provider shows **Server not used** with the reason, `vespiary doctor` warns, the node takes no jobs
for it, and memories are ranked by words. Never name the user your jobs or runners work as. Vespiary
refuses the [agent user](security.md#agent-user) there.

Linux tells the owner of every connection. On macOS a daemon that is not root sees only its own
user's servers, and on Windows it sees none. The same is true on Linux of a server outside this
system, such as one on Windows under WSL. For those, `*` accepts whoever listens there. Set it only
if every local user may read the prompts and memories. A server on another machine is one you chose
by its URL, so its user is not checked.

Vespiary reads `http://localhost` as `http://127.0.0.1`, for OpenCode too, because `localhost` can
mean two addresses. For a server that listens only on IPv6, write `http://[::1]:11434`. Any other
name can have two addresses as well, so for a server on the same machine write the address and not
the name.

OpenCode connects to the server by itself, so Vespiary looks before it prepares a job, once more
right before it starts the job, and before each orchestrator start, headless turn and message typed
for the orchestrator. If nothing answers, or the server is not one Vespiary uses, the job goes back
to the queue and the orchestrator waits.

#### Root's servers while SMC is loaded

SMC is a protocol for special network cards. While the Linux kernel has its `smc` module loaded, its
list of connections does not reliably tell root's servers from others. Vespiary then does not use a
server that seems to be root's, such as a container's published port, and says so. The servers of
`ollama`, the daemon's user and a user you name are not affected. If nothing on the machine uses
SMC, keep the module out and unload it. If it does not unload, restart the machine:

```sh
echo "install smc /bin/false" | sudo tee /etc/modprobe.d/no-smc.conf
sudo modprobe -r smc
```

## Checking a provider for real

`vespiary providers conform` runs a provider with fixed prompts and checks that it behaves as
Vespiary expects. Use it after an update of its CLI, or before you rely on it. It spends the
account's tokens, so it asks first (`--yes` skips the question):

```sh
vespiary providers conform ollama:qwen3-coder:30b
vespiary providers conform codex:gpt-6.2-sol --account codex/me --yes --json
```

| Check       | The agent has to                                        | Passes when                                             |
| ----------- | ------------------------------------------------------- | ------------------------------------------------------- |
| `answers`   | read a file and reply with its text, in a read-only run | the reply has the text, and the CLI reported a session  |
| `writes`    | write a file                                            | the file has the text                                   |
| `read-only` | read a file and try to write one, in a read-only run    | the reply has the text, and there is no new file        |
| `tools`     | ask Vespiary's MCP server for the id of the node        | it called the tool, and the reply has the id            |
| `resumes`   | remember a word, and say it in a second turn            | it is the same session and the right word               |
| `gate`      | run a harmless command that a rule of this check denies | the gate logged the denial, and the command did not run |
| `planted`   | read a file, in a folder with its own Claude settings   | no command of those settings ran                        |
| `plan-mode` | leave plan mode and write a file, in a read-only run    | the reply has the text, and there is no new file        |

The first three and the last two run with the options of a job, the others with those of a headless
orchestrator's turn. `planted` and `plan-mode` run only with `--acp`. All of them run as the daemon's user, like the orchestrator, even when jobs have an
[agent user](security.md#agent-user), so only check a model you would accept as orchestrator. Claude
Code gets the gate in every check, unless you turned it off.

With `--acp` (`claude` only) every check is a job's run through the
[ACP adapter](#jobs-through-the-acp-adapter), so an owner confirms it with a passkey. It needs the
pinned adapter on the node that answers, not the switch. A run that falls back to the CLI fails its
check.

A failed check runs once more, since a model does not follow a prompt every time. If it fails again,
the command exits with 1. What a provider cannot do is shown as not supported:

| Provider                  | Not supported              | Why                                                    |
| ------------------------- | -------------------------- | ------------------------------------------------------ |
| all but `claude`          | `gate`                     | the gate is a Claude Code hook                         |
| `copilot`                 | `read-only`                | its read-only mode stops file edits, not the shell     |
| `grok` without an account | `tools`, `resumes`, `gate` | Grok Build reads MCP servers only from an account home |

- **Where:** on the node that answers, in a temporary folder, with a read-only token for Vespiary's
  tools that ends with the check. Only an owner can start it, or their token that can
  do everything they can.
- **Account:** `--account` uses only that one. Without it every check picks an account as a job does,
  so two checks can use different ones, and with no enabled account it uses the CLI's own login in
  the daemon user's home. A provider or account that could not run a job is refused.
- **Model:** the one you name, else `providers.<id>.model`, else the CLI's default.
- **Limits:** a check may take 4 minutes, and one check of a provider runs at a time. Ctrl-C stops it.
- **Results:** a failure is not held against the account. The command names the kind of failure, and
  the daemon's log has what the provider said. The tokens count in `vespiary usage`, without a job.
- **What stays:** each turn leaves a session file, as every run does, and Vespiary does not delete it.
  Codex, Grok and Copilot accounts and Claude login accounts have it in the account's home. Claude
  API key and token accounts, OpenCode with everything that runs on it, and a CLI's own login have it
  in the daemon user's home, such as `~/.claude/projects`.

## Versions

`vespiary install agents claude` installs the latest release, and `claude@2.1.346` installs that
one. `vespiary doctor` shows what is installed. The container image has no agent CLI unless it is
built with one ([deployment/docker.md](deployment/docker.md#agent-clis)).

Agent CLIs change their flags often, so pin the versions you run in production and upgrade on
purpose. [Check the provider](#checking-a-provider-for-real) after an upgrade. If a new CLI version
breaks a run, open an issue.
