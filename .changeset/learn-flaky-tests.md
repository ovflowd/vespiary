---
"vespiary": minor
---

**Checks** in a project now learns which tests are flaky from second runs that happen anyway, and remembers it for 90 days, so that the **Known flaky** badge of a test stays when the runs behind it are gone. Without a test reader only Node's own test runner and Playwright with its `list` reporter can learn this, not Vitest, which names no test that passed. Beside the badge is when the test last failed by chance. Vespiary runs nothing for this, and it changes no result: it is for people only, no token without a person and no agent gets it. It finds such tests from the first landing after the update, not in earlier runs. A commit that a Retry built again with the same content counts too, once the node that runs the check is updated.
