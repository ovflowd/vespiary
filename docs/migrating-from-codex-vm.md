# Migrating from codex-vm

Vespiary grew out of codex-vm, a private Coder VM that ran a Claude Code orchestrator, a queue of
Codex jobs, a WhatsApp bridge and a set of bash, Python and Node scripts around them. It keeps the
behaviour that worked and replaces the scripts with one daemon. This page maps the old pieces to the
new ones and lists the steps to move a running VM over.

## What maps to what

| codex-vm                                                                         | Vespiary                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `terraform/` Coder template with cloud-init                                      | [`deploy/coder/vm-azure`](../deploy/coder/vm-azure), which installs Vespiary from npm instead of cloning a private bootstrap repository with a token                                                                                     |
| `bootstrap/*.sh` installers                                                      | `vespiary init`, `vespiary install agents`, `vespiary install service`                                                                                                                                                                   |
| `config/vm.env` (`ORCH_REPO_DIR`, `ORCH_REPO_SLUG`)                              | Projects: `vespiary projects add`, any number of them                                                                                                                                                                                    |
| `ORCH_GIT_EMAIL`, `bin/commit_wt.sh`                                             | The executor commits what a job leaves; `executor.gitUser.*`, `executor.signing.enabled`                                                                                                                                                 |
| `bin/codex_queue.sh`, `queue.txt`, `running.txt`, `parked.txt`, `codex_max_jobs` | The queue in the store: `vespiary queue ...`, `swarm.maxConcurrentJobs`, priorities, leases, parking after `swarm.maxAttempts`                                                                                                           |
| `bin/codex_job.sh`, `codex_run_inner.sh`, `codex_watch.sh`, `codex-*` units      | The executor and `vespiary exec-wrapper`; jobs still run as systemd user units when a user manager is there                                                                                                                              |
| `bin/orch_start.sh`, `orchestrator.service`, `orch_resume_prompt.md`             | The orchestrator module (tmux `-L vespiary`), with a resume prompt built from the board, requests, queue and events                                                                                                                      |
| `guard/orch_guard.py`, `orch-guard.timer`                                        | The orchestrator guard: `orchestrator.guard.*` (same defaults: nudge after 5 min idle, restart after 35, at most once an hour)                                                                                                           |
| `orchestrator-watch.*`, `bin/orch_autoyes.sh`                                    | The guard's pane watching. Vespiary never answers a dialog: one left open alerts the humans, who answer it with `vespiary orchestrator attach`. Reads and edits the old script allowed go in the provider's permission settings instead. |
| `broker/orch_broker.py`, `session_hook.py`                                       | The MCP server at `/mcp` with role tokens: `post_request`, `my_requests`, `get_replies`, `get_live_status`...                                                                                                                            |
| `status/orch_status.py`, `orch-status.timer`                                     | `get_live_status`, the dashboard, `vespiary status`, `/metrics`                                                                                                                                                                          |
| `notify/orch_notify.py`, `bin/notify_humans.sh`, `alerts.jsonl`                  | The `notify_humans` MCP tool and the messaging module, on every chat platform                                                                                                                                                            |
| `notify/orch_brief.py`, `orch-brief.timer` (11:00 UTC)                           | `messaging.progress.dailyBrief` (`11:00`) in `instance.timezone` (`UTC`)                                                                                                                                                                 |
| `notify/wa-bridge`, `orch_wa_inbox.py`, `setup-whatsapp.sh`, `wa-qr.sh`          | A `whatsapp` channel: `vespiary messaging add whatsapp`, `vespiary messaging pair whatsapp`                                                                                                                                              |
| `roles.json` (names, phones, roles, `dm`, `authorizers`)                         | People: `vespiary people add <name> --role ... --identity whatsapp:<phone> [--prefer-dm]`; authorizers become `approver`s                                                                                                                |
| `pending_gate.json`, `approvals.log`, `gate_msgs.json`                           | Approvals in the store: chat, dashboard or `vespiary approvals`, with the same `yes <ref>`, quote and 👍 / 👎 answers                                                                                                                    |
| `security/orch_gate.py`, `config/orchestrator-permissions.json`                  | `vespiary gate`, with `security.gate.extraAsk` and `extraDeny` for your own rules, and `providers.claude.permissionMode`                                                                                                                 |
| `bootstrap/setup-signer.sh`                                                      | [`deploy/systemd/vespiary-signer.service`](../deploy/systemd/vespiary-signer.service) and `vespiary sign` ([bare-metal.md](deployment/bare-metal.md#commit-signing))                                                                     |
| `janitor/orch_janitor.py`, `/etc/orch-janitor.json`                              | The janitor module: `janitor.*`, same normal, pressure and critical levels                                                                                                                                                               |
| `orchestrator/CLAUDE.md.template`, `skills/orchestrator`                         | The built-in orchestrator prompt, for any provider                                                                                                                                                                                       |
| `skills/team-context`                                                            | `orchestrator.promptAppend` (`vespiary orchestrator prompt @team.md`)                                                                                                                                                                    |
| 16 self-hosted Claude Code runners, the `runner` user, rootless Docker           | Not part of this release. Keep running them as before; point their MCP at Vespiary (below).                                                                                                                                              |
| `bootstrap/setup-swap.sh`                                                        | The host's job, not Vespiary's                                                                                                                                                                                                           |

What is new: any provider for either role, several accounts per provider, Telegram, Discord and
Slack, a dashboard, a CLI for everything, PostgreSQL and a cluster mode, and per-job tokens instead
of one shared broker.

## Moving a VM over

The simplest path is a new workspace from `deploy/coder/vm-azure` next to the old one, then
switching over. On the old VM, the files below are under `/home/claude` and `/home/coder`.

1. **Create the workspace** with the same orchestrator (Claude Code) and swarm (Codex) providers,
   and your repository as the first project. Open the dashboard with `coder port-forward` and
   register a passkey ([deployment/coder.md](deployment/coder.md)).

2. **Accounts.** Log Codex in for the new account rather than copying `~/.codex/auth.json`:

   ```sh
   vespiary accounts add codex --label me --cli-login
   vespiary accounts test <id>      # prints the command to log in, with the account's CODEX_HOME
   vespiary accounts add claude --label me --oauth-token -   # from `claude setup-token`
   ```

3. **People.** For each entry in `roles.json`:

   ```sh
   vespiary people add alice --role owner --identity whatsapp:15550000001
   vespiary people add bob --role approver --identity whatsapp:15550000002 --prefer-dm   # was in "dm"
   vespiary people add carol --role member --identity whatsapp:15550000003
   ```

   Owners and `authorizers` become `owner` or `approver`; everyone else who may talk to the
   orchestrator becomes `member`.

4. **Rules.** Copy anything you added to `orch_gate.py` into `security.gate.extraAsk` or
   `extraDeny`, the janitor overrides into `janitor.*`, and the project notes from the
   orchestrator's `CLAUDE.md` and `team-context` into the prompt:

   ```sh
   vespiary config add security.gate.extraAsk '\bterraform\s+destroy\b'
   vespiary orchestrator prompt @team-context.md
   ```

5. **Stop the old VM's services**, so two orchestrators and two bridges never answer the same group:

   ```sh
   sudo systemctl disable --now orchestrator.service codex-queue.service orch-guard.timer \
     orchestrator-watch.timer orch-broker.service orch-wa-bridge.service orch-wa-inbox.service \
     orch-brief.timer orch-status.timer orch-janitor.timer
   ```

   Jobs still running there finish on their own; their branches are in the remote once pushed.

6. **WhatsApp.** The session format is different, so pair again. On the phone, remove the old linked
   device, then:

   ```sh
   vespiary messaging add whatsapp
   vespiary messaging pair whatsapp
   vespiary messaging groups whatsapp
   vespiary messaging use-group whatsapp <group-id>@g.us
   vespiary messaging test whatsapp
   ```

7. **The queue.** Re-queue what was waiting in `~/codex_runs/queue.txt`, in order:

   ```sh
   while read -r name mode; do
     vespiary queue add -p <project> --mode "$mode" -t "$name" "@$HOME/codex_runs/$name.prompt.md"
   done < queue.txt
   ```

   Copy `queue.txt` and the prompt files over first.

8. **Cloud sessions and runners** that used the broker: give them a token and the new MCP URL.

   ```sh
   vespiary tokens create --role agent --label cloud-sessions --ttl 90d
   claude mcp add --transport http vespiary https://<host>/mcp --header "Authorization: Bearer <token>"
   ```

   The tools they used keep their names: `post_request`, `my_requests`, `get_replies`,
   `get_live_status`.

9. **Signing.** If the old VM signed commits, move the key to the new signer user, or make a new key
   and register it ([bare-metal.md](deployment/bare-metal.md#commit-signing)).

When the new instance has run a few jobs end to end, stop the old workspace. Its disk keeps the old
state until you delete it.

## Behaviour that changed

- Reviews stop after `swarm.review.maxRounds` (default 5) and the orchestrator asks a human, instead
  of relying on the prompt alone.
- Approvals in direct messages stay off by default, as before, but can be turned on with
  `messaging.approvals.inDm`.
- Jobs get their own short-lived token; a job cannot read other jobs' requests or approve anything.
- A job's branch is `vespiary/<job-id>` unless the job names one.
- The orchestrator's resume after a restart is built from Vespiary's state, so it no longer depends on
  a hand-written resume prompt.
