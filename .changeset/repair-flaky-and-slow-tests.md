---
"vespiary": minor
---

The daily clean-up of follow-ups now also repairs flaky and slow tests of a project's default branch, as far as **Checks** names them. It takes at most five in a job of its own, and at most four such jobs start by themselves in 30 days. Pausing reviews or turning the clean-up off stops them, a test that two repairs did not help moves to **Needs you**, and an agent cannot run such a job again. A person approves every landing of such a job, also with a standing or automatic approval. The request lists the tests and says that Vespiary did not check that they ran. The job reads the names of the tests. Results from satellites do not count. Where work that Vespiary started by itself, such a repair or a clean-up, changes a protected file and also takes tests away, the approval request now names the protected file.
