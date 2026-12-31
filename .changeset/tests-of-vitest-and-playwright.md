---
"vespiary": minor
---

**Checks** in a project now also names the failed and slow tests of a check that runs Vitest (4 and later) or Playwright, without a test reader, as it does for Node's own test runner. There is nothing to set, and no result changes. Vespiary says nothing about a run whose output does not add up, or that prints something after its tests, such as a table of the coverage. The tests that Playwright counts as flaky are not named.
