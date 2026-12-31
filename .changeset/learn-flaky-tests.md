---
"vespiary": minor
---

**Checks** in a project now learns which tests are flaky from second runs that happen anyway, and remembers it for 90 days, so that the **Known flaky** badge of a test stays when the runs behind it are gone. It also works for a check that runs Node's own test runner without a test reader. Beside the badge is when the test last failed by chance. Vespiary runs nothing for this, and it changes no result: it is for people only, no token without a person and no agent gets it. It finds such tests from the first landing after the update, not in earlier runs. A commit that a Retry built again with the same content counts too, once the node that runs the check is updated.
