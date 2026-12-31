---
"vespiary": minor
---

A project's **Checks** now show what runs before work lands and what can be left
out, with a choice between checking everything and leaving out what a change does
not need, and when each check runs. `vespiary projects checks <name>` takes
`--everything`, `--leave-out` and `--set <check=when>`. Projects behave as before
until an owner chooses otherwise.
