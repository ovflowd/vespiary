# Comparing self-hosted agent orchestrators

How Vespiary and similar tools that run agents on your own machines assign work and let you follow
it. The facts are as of 18 December 2026, from the linked documentation of each project.

## How work gets assigned

- [Vespiary](architecture.md#the-queue) keeps a queue of jobs. Orchestrators can split up a request
  and workers claim jobs on eligible [nodes](cluster.md). Each git job gets its own worktree.
- [Paperclip](https://github.com/paperclipai/paperclip#readme) organizes agents by role and
  reporting line. You assign goals and tasks on its dashboard. Agents wake for assignments,
  follow-ups and scheduled work.
- [Orchestrator.inc](https://github.com/ComposioHQ/agent-orchestrator#readme) runs on the desktop.
  Give the project's main agent a task and it starts workers in separate branches and worktrees.
- [Claude Squad](https://github.com/smtg-ai/claude-squad#readme) lets you start and manage
  parallel sessions from one terminal. Each agent runs in tmux with its own git worktree.

## Following and steering work

| Project                                                                     | Where to follow a task                                    | How to intervene                                                                  |
| --------------------------------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------- |
| [Vespiary](dashboard.md)                                                    | Queue, job logs and built-in chat                         | Park, cancel or reprioritize a queued job, or answer an approval                  |
| [Paperclip](https://github.com/paperclipai/paperclip#readme)                | Dashboard with tasks and reported spend                   | Configure task reviews or pause work at a budget limit                            |
| [Orchestrator.inc](https://github.com/ComposioHQ/agent-orchestrator#readme) | Session tabs with chat, terminal and pull request reviews | Switch agents or models during a session                                          |
| [Claude Squad](https://github.com/smtg-ai/claude-squad#readme)              | Terminal session list                                     | Attach to an agent's session. Whether it has a central approval queue is unknown. |
