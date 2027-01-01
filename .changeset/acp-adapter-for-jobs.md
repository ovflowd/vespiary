---
"vespiary": minor
---

Claude Code jobs can run through the Agent Client Protocol adapter
(`@agentclientprotocol/claude-agent-acp`), as a trial that is off by default. Install the pinned
version on a node with `vespiary install acp claude`, then turn it on for the cluster with
`vespiary providers acp claude on`, which takes a passkey. Reviews, the orchestrator and the merge
queue keep the CLI, and a job falls back to it whenever the adapter cannot take the run. Nothing is
installed or changed by an upgrade. Upgrade the primary before its nodes; an older node keeps the
CLI. It was only tested against a stand-in adapter, so run `vespiary providers conform claude
--acp` before you turn it on. A job names the adapter version it was handed to, and why the CLI ran
instead.
