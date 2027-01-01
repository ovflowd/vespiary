---
"vespiary": minor
---

Add the first step towards reviews that no other job can reach: where an admin creates a
`vespiary-review` user, `vespiary install service --systemd-system` installs a launcher of its own for
it, whose unit shows of the data directory only the folders of the agent CLIs and of Vespiary's
helper programs (`.local`, `.opencode`, `bin`), and `vespiary doctor` checks it from inside the
unit. No review runs as that user yet, so nothing about reviews or landing changes and another job on
the same machine can still influence a review. Installs without the user are unchanged.
