---
"vespiary": minor
---

Jobs are now told up to ten of their project's known flaky tests: tests that passed and failed on
the same code on two commits or more, the last time within 30 days. The agent learns that such a
failure may not be its own. Nothing is skipped or accepted because of it, and it needs no memory
note.
