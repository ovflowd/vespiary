---
"vespiary": patch
---

Jobs run as the agent user with the data directory in the daemon user's home, such as
`~/.local/share/vespiary`. The agent unit now lets them write their job folders, worktrees and
clones there, and reviews run where the folders above can only be passed through, not listed.
`vespiary install service --systemd-system` stops, with the command to run, where the agent user
cannot pass through a folder on the way to the data directory, Node.js or Vespiary. On a node with
such a layout, run it again after updating.
