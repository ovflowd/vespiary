---
"vespiary": patch
---

The tmux orchestrator no longer stays stuck with Vespiary's own nudge typed into its prompt. Ctrl-U
deletes one row of a wrapped text, so recovery now presses it until the box is empty, and Vespiary
recognises text it typed even after the box was redrawn: it submits a person's message, or deletes
an automatic nudge and builds a new one. A draft a person typed is never submitted or deleted, and
nothing is pressed while an attached terminal is typing. A new `orchestrator.blocked` alert says why
the orchestrator cannot be woken for 5 minutes and what to do, and ends by itself. If text of its
own can be neither sent nor deleted for 15 minutes, with no terminal attached and no tokens spent,
the session restarts and continues its conversation.
