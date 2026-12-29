---
"vespiary": patch
---

Retry branch verification when the merge queue lands work during branch creation.
Alerts for other protected ref changes show both IDs. Update the primary first so
workers can verify its landings. Inspect earlier alerts before retrying blocked work.
