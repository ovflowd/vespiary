# Orchestrator doctor

If work waits while the orchestrator stops updating its board, the daemon checks the tmux
session automatically. Use the dashboard's State card or `vespiary orchestrator doctor` to see
what it tried.

## When recovery runs

The doctor watches each orchestrator separately. An open request, unacknowledged job or decided
approval must wait for 15 minutes without a new `set_status` update from that orchestrator.
A new item starts its own clock. Updates from another orchestrator do not reset it.

1. The doctor sends one inbox nudge through the normal tmux delivery checks.
2. If the same work still waits five minutes later without a status update, the doctor checks the
   input again and restarts the session with conversation resume.
3. After another five minutes without progress, it raises one `orchestrator.doctor` warning
   and gives up. Check the session with `vespiary orchestrator attach`. A new status or removal
   of the waiting work ends the episode.

The doctor treats an entirely dim or grey placeholder as an empty prompt. Vespiary also turns
off prompt suggestions for new Claude Code tmux sessions. Drafts, dialogs and unreadable prompts block
typing and recovery. Even one character in normal text keeps a draft protected. The console
card shows the reason and an attach command. The existing guard handles pending
submissions, sign-in screens and [usage limits](architecture.md#usage-limits). The doctor does
not start stopped or disabled sessions and does not run in headless mode. There, a turn that runs
for 20 minutes raises an [`orchestrator.blocked` alert](architecture.md#headless-turns) instead.

## Inspect an episode

Read `GET /api/v1/orchestrator/doctor` or `GET /api/v1/orchestrators/:id/doctor` on the leader.
The CLI and these routes only report state. The `doctor` field includes the phase, when it began,
the last board update and, when blocked, a `blockedReason` without pane contents. It is null
before a tmux observation. During escalation the doctor suppresses ordinary nudges and restarts.
Use `vespiary orchestrator attach` to inspect a blocked prompt. Recovery retries on the next
check once the blocker clears.
The MCP tool `get_live_status` includes the main orchestrator’s doctor state.
Audit actions under `orchestrator.doctor.*` identify wake, recovery and alert attempts without
recording pane contents.
