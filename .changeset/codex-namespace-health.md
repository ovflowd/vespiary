---
"vespiary": patch
---

Check Codex user namespaces separately from parent-review PID isolation in
`vespiary doctor`. A worker that can create a user namespace but cannot mount
a matching private `/proc` now reports a parent-review warning. That warning
does not cause a managed upgrade to roll back.
