---
"vespiary": patch
---

Answer `/status` and `/queue` much sooner while many picked reviews are held because their
provider is down. The queue now asks the nodes once for all reviews that share a project, labels,
node and provider, and reads the accounts and each project once for a whole answer, instead of
again for every review and node.
