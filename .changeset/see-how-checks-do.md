---
"vespiary": minor
---

See how the checks of a project do: choose **Checks** under its name in Projects, or run `vespiary projects checks <name>`. Each check of the merge queue and each job of GitHub Actions has a row, such as "Passed 22 of the last 24, usually 4 min. Stopped 3 changes.", and opens to its last runs, the changes it stopped and the tests that failed or were slow. **Known flaky**, **Slow** and **Breaks often** mark the ones that need a look. If a check or test that failed is known flaky or breaks often, the job and the merge queue say so beside the failure. A label is information: it changes no result and leaves out no check. All runs of one commit on one branch count as one result, and there is no label below five. A check that ends after its project got another repository is no longer kept. Update the primary first; nodes need no update for this.
