---
"vespiary": minor
---

The merge queue now leaves out the checks that the plan of a change does
without, and runs them after it landed. That happens only for steps that a
project's list sets to `when-it-matters` or `after-landing`; where a standing
approval or the orchestrator can land without a person, only for those with
`skipAlone`. A step that picks its own tests then runs its `whole` command. Two
wrong choices in 20 landings make the queue run every check again until the list
changes. In a cluster, upgrade every node that can lead before you set such a
step.
