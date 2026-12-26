# Comparing self-hosted agent orchestrators

As of 18 December 2026, these tools, open source or source-available, let you run agents on your own machines.
The links below point to the project documentation used for each comparison. Unknown means the
linked source does not establish support.

## How work gets assigned

- [Vespiary](architecture.md#the-queue) keeps a queue of jobs. Orchestrators can split up a request
  and workers claim jobs on eligible [nodes](cluster.md). Each git job gets its own worktree.
- [Paperclip](https://github.com/paperclipai/paperclip#readme) organizes agents by role and
  reporting line. Assign goals and tasks from its dashboard. Agents wake for assignments,
  follow-ups and scheduled work.
- [Orchestrator.inc](https://github.com/ComposioHQ/agent-orchestrator#readme) runs on the desktop.
  Give the project's main agent a task and it starts workers in separate branches and worktrees.
- [Claude Squad](https://github.com/smtg-ai/claude-squad#readme) lets you start and manage
  parallel sessions from one terminal. Each agent runs in tmux with its own git worktree.

## Reviewing work

| Project                                                                     | Where to follow a task                                    | How to intervene                                                         |
| --------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------ |
| [Vespiary](dashboard.md)                                                    | Queue, job logs and built-in chat                         | Park a queued job or answer an approval                                  |
| [Paperclip](https://github.com/paperclipai/paperclip#readme)                | Dashboard with tasks and reported spend                   | Configure task reviews or pause work at a budget limit                   |
| [Orchestrator.inc](https://github.com/ComposioHQ/agent-orchestrator#readme) | Session tabs with chat, terminal and pull request reviews | Switch agents or models during a session                                 |
| [Claude Squad](https://github.com/smtg-ai/claude-squad#readme)              | Terminal session list                                     | Attach to an agent's session. Central approval queue support is unknown. |
