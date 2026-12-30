---
"vespiary": patch
---

A satellite now acts only on what the primary gave it. A job keeps its own branch names, finished
work goes to the branch it was queued for, only writing jobs get a push grant, a job's agent token
ends with its lease, and a Mac gets local-model jobs only. A satellite leaves a review of its own
work to another node where there is one; if it reviews it itself, a person decides the landing, so
with a single satellite a standing or automatic approval asks you. A review starts at a commit the
target or an earlier approval has. Update the satellites too: an older one still starts a review
where the work said it started.
