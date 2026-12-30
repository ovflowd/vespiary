---
"vespiary": patch
---

Work stacked on a job branch that was never pushed can be reviewed again in a project with a Git
host. The review compares with the commit Vespiary recorded for the job that owns the branch, where
the host does not have the branch. The reviewer and the approval cards say that the work stands on
work that has not landed, and name the job. No standing or automatic approval lands it until that job
has landed or has an approving review of its own that a standing approval would accept. Update the
primary first, then the satellites that run reviews.
