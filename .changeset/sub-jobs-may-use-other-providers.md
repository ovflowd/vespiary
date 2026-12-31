---
"vespiary": minor
---

Jobs started by a job's agent can now move to a fallback at a usage limit instead of waiting, as
other jobs do. The agent can also send such a job to the swarm provider or to a provider listed in
`swarm.fallbacks`; `ollama` and `mlx` take only read-only work this way. A job pinned to an account
keeps its jobs on that provider.
