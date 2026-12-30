---
"vespiary": minor
---

Retrying a job preserves upstream files and unresolved conflicts. A fresh start or a return from
another node keeps the old working files, index and its staged content under the job folder.
When replacement stops partway through, the next retry restores the draft or finishes the reset.
A plain retry keeps ignored files where they are.
