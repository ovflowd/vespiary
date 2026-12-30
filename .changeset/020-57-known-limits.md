---
"vespiary": patch
---

Known limits of this release:

- A hostile job can make the review and the **Changes** tab show other text than the pushed commit
  holds. Look at the change on the Git host before you approve work of a job that read text from
  strangers, and use no standing or automatic approval for such projects.
- In file projects, approve a write back only for jobs you trust.
- Pages served on other ports of the same host receive the dashboard's session cookie.
- A node that was taken over can hold up other jobs' work.
