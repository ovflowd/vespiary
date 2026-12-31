---
"vespiary": minor
---

An owner can let single checks be left out also of work that lands without a
person: **Also leave out when work lands without you** under a project's
**Checks**, or `vespiary projects checks <name> --without-you <check=no>` to
take it back. It is off for every check, and turning it on takes a passkey on
the dashboard, also where the list is written as `checkSteps`. The leave is for
a step's name and command, and ends when the queue stops running that command.
