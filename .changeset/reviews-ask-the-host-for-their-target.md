---
"vespiary": patch
---

A review in a project with a Git host looks its target up with the host alone, never in the shared
clone, where a job could make a branch or tag of that name and so hide changes from the review. If
the host no longer has the target, the review now stops with "the target branch is gone" instead of
comparing with the default branch or with where the work started. The same goes for a target that was
written as a shortened commit ID or as an expression such as `main~2`. Push the target again and
retry the review, or queue the work again with a target that the host has. Update the satellites that
run reviews too.
