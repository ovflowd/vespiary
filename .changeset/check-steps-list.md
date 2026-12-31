---
"vespiary": minor
---

A project can list its merge queue checks in `providerOverrides.checkSteps` with when each one is needed. Every check still runs; the list prepares for leaving some out. Changing the list starts the checks and the approval of waiting work over, and only an owner can change it. A list that cannot be read is reported, and all checks run.
