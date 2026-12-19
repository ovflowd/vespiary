# Orchestrator doctor

Use the doctor to find out why a tmux orchestrator stopped responding, see what the daemon tried
and decide whether to retry recovery.

## Inspect a session

On the leader, run these commands as an admin. The first two only inspect the session. The last
one applies at most one remedy, subject to the same limits as the timer.

```sh
vespiary orchestrator doctor
vespiary orchestrator doctor --id main --json
vespiary orchestrator doctor --fix
```

The report includes the current classification, the last 20 observations with timestamps and
capture hashes, the last action and the proposed action. The dashboard shows the diagnosis
and last recovery on the orchestrator's state card. **Run doctor** runs one pass. Check
`vespiary orchestrator status` for `stuck: <reason>`.

## How recovery works

Each enabled tmux orchestrator has its own check every 30 seconds, backing off to two minutes
when healthy with no waiting work. The leader checks the terminal independently of the
controller's guard. It leaves manually stopped, disabled and headless sessions alone.

| Classification                   | Response                                                                                                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `working`                        | Wait for the agent to finish.                                                                                                                                 |
| `idle-empty`, `ghost-suggestion` | Wake it when work has waited for the nudge interval. A dim suggestion counts as empty. Check that the CLI took the wake.                                      |
| `own-nudge-unsent`               | After a minute, recheck the complete input, clear only the generated line and submit one fresh wake for work still waiting.                                   |
| `human-draft`                    | Leave the input alone. Alert after five minutes.                                                                                                              |
| `dialog`                         | Press Enter only on Claude Code's complete introductory security notes page. Report other dialogs with their masked text. Answer permission prompts yourself. |
| `login/setup`                    | Alert and switch to a healthy fallback if available.                                                                                                          |
| `usage-limit`                    | Switch to a healthy fallback or alert if none is available.                                                                                                   |
| `context-full`                   | Restart with continuation on a full context or a compaction screen.                                                                                           |
| `crashed`, `tmux-missing`        | Start the session again.                                                                                                                                      |
| `unreadable`                     | After three consecutive checks, restart once tmux can establish whether a session exists.                                                                     |

While delivered work still waits, the doctor also checks when this orchestrator last called
an MCP tool, including `set_status`. If two nudge intervals pass after delivery or the last
call, whichever came later, even a moving spinner counts as `stuck: unresponsive`. The doctor
restarts the session. Drafts and dialogs retain their own handling.

The [nudge interval](configuration.md) is `orchestrator.guard.nudgeAfterIdleSec`, five minutes by
default. Normal reminder cooldowns and finished-job limits still apply. The doctor checks the
leader lease and reads the pane again before acting.

## Choose a fallback

By default, an unpinned session can use another enabled account of the same provider. A pinned
session stays on its account. To specify alternatives, set `orchestrator.failoverAccounts` to an
array of account IDs. This shared list can include accounts from other providers. Use an empty
array to prevent automatic switching.

The doctor checks CLI availability and login files, skips accounts cooling down or out of quota,
and prefers higher weights. Switching providers uses the new provider's default model and effort.
A different account starts a new conversation with the resume prompt. Your saved provider and
account stay unchanged.

## When recovery pauses

Each remedy has a minute of cooldown and up to three attempts in a rolling hour. If another
attempt would exceed the cap, the doctor sends one notification with the recent capture records
and pauses. The pause survives a daemon restart and the end of the hour. A change of diagnosis
ends the pause. To retry sooner, choose **Retry recovery** or run
`vespiary orchestrator doctor --retry`.

The doctor keeps the last three masked terminal excerpts encrypted for the cap notification.
Drafts, unsent nudges and login screens are omitted from those excerpts.

The audit log records `orchestrator.doctor` with the actor, state, action, result and SHA-256
hashes before and after each attempt. A missing capture uses the condition name as the hash
input. Use `vespiary orchestrator pane` for a masked snapshot or `vespiary orchestrator attach`
to finish setup or answer a dialog.
