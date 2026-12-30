---
"vespiary": minor
---

An approval now counts for the reviewed commit, not for one tested candidate. When the target
moves, the queue builds the work again, runs the checks again and lands it without asking again,
unless an agent or a command had to change something to make it fit, a merge driver such as
`union` was needed to avoid a conflict, or the target was rewritten. If there are no local
checks and required CI names no checks or is off, the queue asks again.
